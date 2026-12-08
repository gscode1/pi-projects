# Mid-turn `pp_send`: implementation document

Status: phase 1 built (t191, 2026-12-07; design.md §3.2, §3.3, decision 45); phase 2 built (t196, 2026-12-07; design.md §3.3, decision 46); phase 3 built (t199, 2026-12-07; design.md §3.3, decision 47). Open: codex and Rex hosts (§7.3). Replaces the t177 plan. Evidence: t175 (`steer-pp-send.md`),
t176 (`steering.md`), t177 runs, the t179 review (`midturn-review.md`) and the t182 gap check
(`midturn-gap.md`), all in the coordinator's `.pp/memory/`, and the opencode steer spike (2026-12-07). When a phase ships, its parts go into
`docs/design.md` (§3.2 `pp_send`, §3.3 flags table, §4 if a guarantee changes, §6, §8) in the same PR;
this file is deleted when no phase is left open (AGENTS.md: one design page).

Tested CLI versions (macOS, 2026-12-07): pi 1.8.0, claude 2.1.337, agy 1.5.25, opencode 2.4.4,
codex 0.174.0. Any other version needs the phase's smoke runs again.

## 1. Status and decisions

Operator decisions, 2026-12-07:

| # | Decision |
|---|---|
| D1 | Build phase 1 (pi + claude + the common machinery) when the operator says start. Not before. |
| D2 | agy gets **true mid-turn through `agy acp`** (phase 3), in agy's normal configuration directory (no private `--gemini-dir`), so it keeps its conversations and this project's memory opt-in. Accepted with it: the MCP deny does not work under ACP ([agy #1966](https://github.com/google-antigravity/antigravity-cli/issues/1966), §7.2 risk 1). Retest on every agy upgrade. Operator, 2026-12-07; replaces the earlier stream-json next-turn choice. |
| D3 | codex app-server is deferred. codex keeps an honest refusal with the stop-then-send hint. Reopen condition in §7.3. |
| D4 | opencode gets mid-turn delivery through its own private `serve` (phase 2): **proven (2026-12-07)**, 21/21 steers read mid-turn on paid DeepSeek and the free model (§3.3). |
| D5 | Rex host threads wait until a host needs them; host turns stay in print mode and refuse. |
| D6 | Budget about 2,970 lines of source and 2,330 of tests (now 2,736 / 2,079) (operator, 2026-12-07). |
| D7 | MCP and tool configuration stays in `pp.json` `agentArgs`; no new config. It has no effect on local agy turns once they run ACP (D2). |
| D8 | `pp_send` to a running turn queues by default; no `now` flag (review Q2; accepted 2026-12-07). |
| D9 | A message that arrives after the agent's last step runs as one more step for stdin agents (review Q3; accepted 2026-12-07). |

**No silent drops.** Every agent either accepts a mid-turn `pp_send` or the call fails with the
exact reason and the fallback. An accepted message is either confirmed read or named in the
turn's report as not confirmed read.

| Agent | `pp_send` during a turn | When read | If not |
|---|---|---|---|
| pi | accepted (phase 1) | after the current tool batch, before the next model call | refused: host thread, old turn, turn ending |
| claude | accepted (phase 1) | after the current tool result | same |
| opencode | accepted (phase 2, built t196) | before the next model call, after the running tool ends | same |
| agy | accepted (phase 3, built t199), ACP | after the current tool | same |
| codex | refused: "codex exec has no input channel" | — | hint: pp_stop, then pp_send after its report |

"Mid-turn" never means "now": no route changes a model request in flight or interrupts a
running tool. A 10-minute test run delays a correction by up to 10 minutes.

## 2. Architecture

Unchanged premise (design §2, §3.3): one detached headless run per turn; no daemon. What changes
for a live turn: pp-run holds the agent's **stdin as a pipe** and is the protocol client for that
one run. stdout stays a file descriptor on `out.jsonl`, so the agent's output never passes through
the wrapper.

```
coordinator (pp_send)                  pp-run (detached, 250 ms timer)        agent (stdin pipe)
──────────────────────                 ───────────────────────────────        ──────────────────
startTurn: mkdir turns/<n>/inbox  ──►  spawn agent, write prompt line   ──►   reads prompt, works
                                                                               │ stdout → out.jsonl
queueMessage:                          tick:
  write .tmp in turns/<n>/               1 tail out.jsonl from offset   ◄──── receipts, settle event
  rename → inbox/<name>.txt  ────►       2 receipt k → files of delivery k:
  (ENOENT → "ending")                      *.sent → *.read
                                         3 *.txt present → one delivery  ──►   next model call
                                           line to stdin, *.txt → *.sent       sees it
                                         4 settled, nothing to send:
                                           rename inbox → inbox.closed,
                                           end stdin, start 60 s grace   ──►   EOF → exits
                                         5 deadline / grace → killTree
                                       exit → finish(): close inbox, list
                                         every file not *.read → result.unread
poller (lost turn) ─────────────────►  same finish(): .sent counts as unread
```

opencode differs in two places (§3.3): step 3 is an HTTP POST to its private server, not a
stdin line, and step 2 reads receipts from that server's inbox, not from `out.jsonl`. agy (§3.4) uses
the same pipe for JSON-RPC (ACP), so its stdout in `out.jsonl` also carries the responses.

Rejected alternatives:

- **Append to the agent's session file.** pi's session is an id/parentId tree and a running pi
  keeps its leaf in memory: an outside append is an orphan branch or is overwritten, and the
  running turn never reads it (t175, t176). The same holds in spirit for the other agents.
- **RPC-only supervisor** (a long-lived process holding agents, as in pi-projects-old). Design §2
  rejects it; the coordinator cannot hold the pipe of a detached process; a daemon dies with the
  pane or pi. The inbox is files, so a coordinator restart loses nothing.
- **Stop and resume** (`pp_send(..., restart)`). Loses the partial answer and the in-flight tool
  (a half-done `npm i`, commit or push), re-reads the context, and needs a pending state the poller
  enforces. It stays the documented manual fallback (pp_stop, wait for the report, pp_send).
- **A pi steer extension** (`-e`, t176): pi only, and loads an extension into `--no-extensions` runs.
- **codex `queue`**: next turn only (t177). **codex app-server**: §7.3.
- **agy stream-json input:** next turn only (D2).
- **agy ACP with a private `--gemini-dir`:** removes MCP, but also the project's memory opt-in,
  `session/load` of existing conversations and the operator's `GEMINI.md` (D2).

## 3. Per agent

All stdin routes write one JSON line per prompt or delivery (agy: JSON-RPC, §3.4). A delivery's text is
`The coordinator adds, during your turn:\n<m1>\n\n<m2>` (no report reminder; the turn's prompt has
it). Receipts are matched by this prefix and counted: the k-th receipt in this turn's `out.jsonl`
confirms the k-th delivery (agy and opencode confirm differently, §3.3, §3.4).

### 3.1 pi 1.8.0 (phase 1)

- argv (live): `pi --mode rpc --no-extensions --no-approve [--no-context-files] --session-id <id> <agentArgs> [--model m] [--thinking t]`.
  No prompt argument. pp itself loads no extension (bare `--no-extensions`), so no
  `extension_ui_request` can block. `agentArgs` with `-e builtin:mcp` only emits a `notify`
  request, which needs no answer (A5, checked). An `agentArgs` extension that opens a dialog would
  wait until the 60 s grace or the deadline; documented, not handled.
- stdin (prompt and delivery alike; `steer` alone is lost after settle, t175):
  `{"type":"prompt","message":"<text>","streamingBehavior":"steer"}`
- Timing: after the current tool batch, before the next model call; pi also polls after a final
  text answer and then runs one more turn (agent-loop.js:191). `one-at-a-time` mode: one delivery
  per step, so several deliveries land over several steps, in order.
- Read: `message_end` with `message.role == "user"` whose text starts with the prefix.
- Settled: `agent_settled`, or `{"type":"response","command":"prompt","success":false,"error":…}`
  (rpc-mode.js:333; a refused prompt never settles otherwise). The parser takes the latter as
  `completed: true, error`.
- EOF: pi exits 0 at once, **also mid-turn** (aborts the turn; checked). Resume afterwards works.
- Refuses: nothing at the stdin level; a provider error gives `message_end stopReason:error`,
  `agent_end`, `agent_settled` (checked), already parsed as an error.

### 3.2 claude 2.1.337 (phase 1)

- argv (live): today's argv (agents.ts:105-117) plus `--input-format stream-json --replay-user-messages`,
  minus `-- <prompt>`. Research threads keep the `env CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` prefix.
- stdin: `{"type":"user","message":{"role":"user","content":"<text>"}}`
- Timing: after the current tool result, same `result` (`num_turns: 2`). Two messages 1 s apart
  were both replayed after one tool result. A message after `result` starts another model turn in
  the same process (another `result`; the parser already joins all `result` texts).
- Read: a replayed `{"type":"user"}` line whose `message.content` is a string starting with the prefix.
- Settled: `result`. EOF mid-turn: the turn finishes, then exit 0 (checked). Background task:
  stdin closed at the first `result`, claude stays, emits a second `result`, exits (checked) —
  unless it outlives the 60 s grace (§5 item 1).
- `--resume` and `--session-id` both work with stream-json input (t182).

### 3.3 opencode 2.4.4 (phase 2, built in t196; design.md §3.3 is the current description)

Spike result: 21 of 21 mid-turn deliveries on paid DeepSeek (`deepseek-flash`, `deepseek-v4-pro`)
and on opencode's free model, each read before the next model step of the same `run`. The t182
failure was a probe bug: `out.jsonl` shows a tool only when it ends, so the probe's POST landed
after the last model step.

- argv: `sh -c` script: `trap` that kills the server on exit;
  `opencode serve --hostname 127.0.0.1 --port 0` to `turns/<n>/server.txt`; wait (30 s cap) for
  `server listening on http://127.0.0.1:<port>`;
  `opencode run --server <url> --auto --format json --session ses_<32 hex> -- <prompt>`; then the
  shutdown handshake below; exit with `run`'s code. `OPENCODE_SERVER_PASSWORD` is random per turn,
  set by pp-run in the env only (never argv or disk); pp-run refuses to start when it is empty (an
  empty password means an open server). `OPENCODE_DISABLE_FILEWATCHER=1` and `OPENCODE_CONFIG_DIR`
  stay. `--standalone` goes.
- send: `POST <url>/api/session/<id>/prompt` with `{"text":"<text>","delivery":"steer","resume":false}`,
  basic auth user `opencode`. **Always `resume:false`**: with `resume:true` a message that misses
  the run starts a new run after `run` exits (invisible in `out.jsonl`), and a kill during it leaves
  a "server restarted" notice the next `serve` acts on.
- Timing: before the next model call, even mid-work (after the running tool ends).
- Read: **only from opencode's session inbox.** The steer text never appears in `out.jsonl`.
  A delivery counts as read when it is gone from `GET <url>/api/session/<id>/inbox` on a later tick
  (then `.sent` → `.read`). pp's prefix and count rule does not apply.
- Settled: `run` exits. **Shutdown order:** after `run` exits, the script writes
  `turns/<n>/run-exit` and waits (10 s cap) for `turns/<n>/server-done`. On `run-exit` pp-run asks
  the inbox once more, renames what is gone to `.read`, `DELETE`s every leftover item
  (`/api/session/<id>/inbox/<item>`), leaves those files `.sent` (unread), closes pp's inbox and
  writes `server-done`; only then does the script kill the server. The cap keeps a dead wrapper
  from holding the server; its leftovers are then unread by the `.sent` rule. About 5 source lines.
- The prompt stays in argv, so the 120 kB check stays for opencode.
- Needs one optional async `send` (HTTP) and `pending` (inbox GET) in the `live` entry; it is the
  second implementation, so it is added in phase 2, not in phase 1.

### 3.4 agy 1.5.25 (phase 3, ACP, built in t199; design.md §3.3 is the current description)

Observed in t177 and t182 and rechecked in t199; the supersede behaviour is not a documented contract.

- argv (live): `agy acp --dangerously-skip-permissions`, in agy's normal directory. No `--gemini-dir`.
  `agy acp` has no `--settings` and exits 1 with its usage text when given one (checked), so the
  live argv omits pp's default deny **and drops `--settings <json>` from `agentArgs`**. `--model` and
  `--effort` (thread or `agentArgs`) become `session/set_config_option` (`model`, `thought_level`)
  instead of flags.
- Client: a ~15-line JSON-RPC `request(method, params)` helper in pp-run that writes the request to
  stdin and resolves when the response with its id appears in the tailed `out.jsonl`. Sequence:
  `initialize`, `session/new {cwd, mcpServers: []}` (resume: `session/load`; it loaded a conversation
  made by `agy -p`), `set_config_option`, `session/prompt`. `mcpServers: []` is only the client's
  list; agy's configured servers still load.
- Delivery: another `session/prompt`. It supersedes the running one: the earlier request answers
  `stopReason: end_turn` at once, the running command is not cancelled, and the agent reads the new
  text after it.
- Read: a `session/prompt` after the first whose request got a response. Settled: the response to
  the **last** `session/prompt`. No ACP failure falls back to another mode: the turn fails with
  agy's error.
- Parser: the session id comes from `session/new`; the answer is the `agent_message_chunk` updates
  (skip those `session/load` replays); `completed`, error and usage come from the `result` (or
  `error`) of the **last** `session/prompt`. The stream-json parser stays for host turns (D5) and
  old turns, and the viewer gets an ACP branch.
- Built (t199) with three changes, in design.md decision 47: usage is summed over every prompt answer (each
  covers only its own model calls); the answer is the text after the last tool call; a prompt answer followed
  by more agent output does not complete the turn (a killed turn would look finished from the superseded answer).
  Also checked: `set_config_option` `model` takes a variant id (`gemini-4-hydrogen-low`) and sets
  `thought_level` from it, so `model` goes first; an unknown model or level answers error -32602.

### 3.5 codex 0.174.0 (deferred)

`codex exec` reads its prompt once; refused. `codex app-server` `turn/steer {threadId, expectedTurnId, input}`
works as transport (t177, t182), but see §7.3. Today's exec argv loads no user config
(`--ignore-user-config`), so `notify` is off; an app-server route must add `-c 'notify=[]'` (A6).

## 4. `pp_send` contract

- **Signature unchanged:** `pp_send(thread, message, timeout?)`. Description: "Start the thread's
  next turn with this message; the agent resumes its session. While a turn runs, the message is
  handed to it (read before its next step) or refused with the
  reason. Refused at the cap."
- **Which turns accept:** the running turn's `run.json` has `live: true`. Absent (host thread,
  agents without a route, turns started before the upgrade) → refused.
- **Inbox:** `turns/<n>/inbox/`, created by `startTurn` for a live turn. File name
  `<epoch ms, 13 digits>-<coordinator pid>-<counter, 4 digits>.txt`; written as
  `turns/<n>/.<name>.tmp`, then `rename` into `inbox/` (atomic). ENOENT on the rename: the inbox is
  `inbox.closed`, the turn is ending; the temp file is removed.
- **States of a file:** `.txt` queued → `.sent` written to stdin → `.read` receipt seen. Only pp-run
  renames after queueing. `finish()` first renames `inbox` → `inbox.closed` (if not done), then lists.
- **Order:** by file name. All `.txt` present at one tick go as one delivery, joined in name order.
- **timeout:** refused while a turn runs: "timeout only applies to a new turn; the running turn
  keeps its deadline". No per-message timeout; the turn's deadline bounds it.
- **Checks:** NUL refused (as today); no size limit beyond the existing 120 kB argv check, which
  applies only where the prompt is in argv (print-mode and host turns, opencode).
- **Tool results** (one line):
  - queued: `t3 turn 4 is running; message queued, read before its next step. Its report says if it was not read.`
  - ending: `t3 turn 4 is ending; not delivered. pp_send it again after its report.` (claude: a
    background task may still be running.)
  - refused: `t3 already has a running turn (4); <reason>. Wait for its report, or pp_stop it and pp_send after.`
    Reasons: `codex exec has no input channel`,
    `it runs on Rex host <h>`, `this turn started without a message channel`.
- **Result:** `result.json` gains `unread?: string[]` (first 200 chars each; absent when empty).
- **Report line** (reports.ts), appended when `unread` is non-empty; not a failure:
  `2 mid-turn messages were not confirmed read: "<first 100 chars of the first>"; pp_send them again if still needed.`
- **Turn end:** settle with nothing pending closes the inbox; later sends get "ending", then start
  the next turn once `result.json` exists.
- **Stop (pp_stop), deadline kill:** the tree is killed as today; `finish()` lists `.txt` and `.sent`
  as unread next to "stopped by the coordinator" / "deadline reached".
- **Lost (wrapper died):** the poller's `finish()` does the same; a `.sent` file whose receipt the
  dead wrapper never renamed is reported unread (the safe side). Note: wrapper death now sends EOF;
  pi aborts its turn, claude finishes it (and is then reported finished, not lost).
- **Host threads:** print mode, `live` absent, refused (D5). Their pulled `result.json` has no `unread`.
- **Research threads:** pi and claude only; same route (pi `--no-context-files` under rpc, checked).
- **Visible:** the viewer and `pp_read` render a user message with the prefix as `› coordinator: <text>`.
- **Guide** (state.ts, Threads block): "pp_send to a running thread adds to its current goal (a
  correction or detail); a new goal waits for the report. codex and host threads refuse: pp_stop,
  then pp_send."

## 5. Implementation checklist

Review must-fixes (M1-M8, t179 §3) and gaps (A1-A6, t182 §A). Line numbers at ec7db35.

| # | Where | Change | Lines src/test |
|---|---|---|---|
| 1 (M2) deadline/settle ordering | pp-run.ts:111-115, pp-run.ts:57 | Timer order: tail → receipts → deliver → settle/close → grace → deadline. After settle, a kill (60 s grace after stdin end, or the deadline) does not set `timedOut`, so finish() line 57 does not override a completed parsed result. A `.sent` delivery still unread at settle waits for at most one more settle, then the inbox closes and it is unread. | 7 / 15 |
| 2 (A2) stdin close is an `error` event | pp-run.ts:101-105 | `child.stdin.on("error", () => {})`: EPIPE after the agent closed stdin emits an event, not a throw; unhandled it exits the wrapper 1. The delivery stays `.sent` → unread. | 1 / 6 |
| 3 (M4) timer try/catch | pp-run.ts:111-115 | `try { tail; deliver; settle } catch {}` around the new body; a throw leaves messages unread and the turn running. Deadline check stays outside the try. | 3 / 8 |
| 4 (M5) `run.json` live field | home.ts:40-48, threads.ts:106-113, pp-run.ts:101 | `RunSpec.live?: boolean`; `ArgvOptions.live`; pp-run uses `stdio: ["pipe", out, out]` and writes the first prompt line (from `prompt.md`) only when set. | 3 / 5 |
| 5 (M6) finish() reads the inbox | pp-run.ts:37-78, home.ts:62-73, home.ts:100-105 | `paths.inbox`/`inboxClosed`; finish renames `inbox` → `inbox.closed` (ENOENT ignored), lists files not ending `.read` in name order, puts `unread` in the result. Shared by wrapper and poller (threads.ts:276, rex.ts:151/156/174). | 8 / 10 |
| 6 (M7) setup `</dev/null` | pp-run.ts:92 | `(\n${spec.setup}\n) </dev/null`. A setup `read x` swallowed the prompt without it (t182). No setup rule, no marker wait. | 0 / 3 |
| 7 (A3) host threads stay in print mode | threads.ts:108 | `live: !meta.host && !!agents[meta.agent].live` into argv and RunSpec. Removes the version skew between coordinator and host (rex.ts:226 respawns from `run.json`). | 1 / 4 |
| 8 bare `--no-extensions` for pi rpc | agents.ts:68-78 | Live argv: `--mode rpc` instead of `-p --mode json`, keep `--no-extensions`, drop the prompt. No pp extension is loaded. | 3 / 3 |
| 9 (M6) receipt rename | pp-run.ts timer (new) | Keep `deliveries: string[][]` in memory; the k-th receipt renames delivery k's files `.sent` → `.read`. | 5 / 10 |
| 10 (A6) codex `-c notify=[]` | agents.ts:213-222 | Note only: needed if app-server reopens; exec with `--ignore-user-config` already has no notify. | 0 / 0 |
| 11 (M3) pi refused-prompt parse | agents.ts:80-99 | A `response` with `command: "prompt"`, `success: false` sets `completed = true` and `error = String(e.error)`; `live.settled` matches it. | 3 / 10 |
| 12 claude live argv | agents.ts:105-117 | Add `--input-format stream-json --replay-user-messages`, drop `"--", protect(prompt)` when live. | 3 / 3 |
| 13 `live` table entries | agents.ts (pi, claude; opencode and agy in their phases) | `live?: { line(text): string; settled(e): boolean; read(e): boolean }`. A field in the table, not a layer. | 8 / 6 |
| 14 E2BIG check per mode | threads.ts:99-100 | Only when not live (prompt in argv). | 1 / 4 |
| 15 queueMessage | threads.ts (new, next to startTurn) | §4 checks, temp + rename, ENOENT → "ending", returns the tool text. | 16 / 20 |
| 16 pp_send branch | extension.ts:299-315 | If the thread's turn is running, call queueMessage; new description. | 6 / 6 |
| 17 report line | reports.ts:31 | Append the unread line. | 3 / 4 |
| 18 viewer rows | view.ts:35-45 | pi user `message_end` and claude replayed user strings with the prefix → `› coordinator:`. | 4 / 4 |
| 19 guide | state.ts:117 | The guide sentence (§4). | 2 / 0 |
| 20 (M1) status per agent | this doc §1 | Done here. | 0 / 0 |
| 21 (M8) smoke list | this doc §6.2 | Done here. | 0 / 0 |
| 22 pid reuse on kill (§8.2) | proc.ts `isSameProcess`, threads.ts:217-228 `stopThread`, threads.ts:268-276 `sweepLost` | A strict variant for kill paths: alive **and** a recorded start **and** `processStart` returns the same. `isSameProcess` stays as is for "still running?". `stopThread`: unverified → kill nothing, write no stop marker, answer that pid N could not be verified. `sweepLost`: past the deadline and unverified → no kill, write the lost result naming the pid. Test: a live process in `pid.json` with `agentStart: null` survives both (`now` passed in). | 8 / 15 |
| 23 pi resume found no session (§8.2) | agents.ts pi `parse`, home.ts `RunSpec`, threads.ts `startTurn`, pp-run.ts `finish` | `Parsed.newSession` when a non-JSON line contains `No project session found with id`; `RunSpec.resume` set when `startTurn`'s `n > 1 && started`; `finish()` turns both into an error (the answer is kept). Test: warning with `resume` → failed; without → success; the phrase inside a JSON event → success. | 6 / 12 |
| 24 SIGHUP (§8.2) | pp-run.ts `spawnWrapper` | No handler. Test only: the spawned wrapper leads its own process group (`ps -o pgid=` equals its pid). | 0 / 6 |
| 25 stdout EPIPE (§8.2) | — | Nothing to change; the first code that calls `process.stdout.write` brings the handler and its test. | 0 / 0 |
| 26 seam types (§8.1) | agents.ts:5, home.ts | Move `AgentName`, `Thinking` and `Usage` into agents.ts (home.ts imports or re-exports them) and drop the unused `THINKING` import. A move; the type-check is the test. | 0 / 0 |
| A1 opencode steer unproven | §3.3 | Resolved: proven 2026-12-07 (the t182 failure was a probe bug). Always `resume:false`; receipts from the inbox; shutdown order. Phase 2. | — |
| A4 agy ACP isolation | §3.4, §7.2 | Private `--gemini-dir` not taken; MCP exposure accepted (D2). Phase 3. | — |
| A5 pi MCP unreachable today | pp.json (repo) | Pre-existing, not this work: add `codemode` or `tool_search` to the pi `--tools` in `agentArgs`. Separate issue. | 0 |

Phase 1 total, items 1-9, 11-19 (agy's ACP client is phase 3, §7.1): about **120 source / 125 test** lines.
**Built in t191: about 175 source / 175 test lines** (2,929 / 2,279 in total), so phases 2 and 3 (~98 source)
no longer fit the 2,970 budget as estimated. Item 26 is done there too. Two corrections to this plan, in design.md
§3.3 and decision 45: item 1's "waits for at most one more settle" can wait for the deadline when the settle
seen was the unread line's own (an agent that takes it without the echo), so an unread line also closes after
`idleMs` (60 s, a `RunSpec` field) without output; and a receipt resets the settle count, since a settle seen
before the echo of a line would end stdin while pi works on it (EOF aborts pi). The 60 s grace of item 1 is
the same `idleMs`.
Items 22-26 (potok, §8; line numbers at 83cc9b0) are independent of the phases: about **14 source / 33 test** lines.
22 and 23 are done (#328, 2026-12-07) and 25 needs no change; item 24's test and item 26 are open.

## 6. Tests

### 6.1 Automated (no real agent, no real clock for deadlines)

`test/fake-agent.mjs` gains `FAKE_STDIN=pi|claude` (phase 3 adds `agy`, JSON-RPC): read stdin lines; for each prompt or
delivery print the agent's receipt record, wait `FAKE_STEP_MS`, print the fixture's answer and the
settle record (`agent_settled` / `result`); exit 0 on EOF. Switches: `FAKE_STDIN_IGNORE` (never
echoes a receipt), `FAKE_REFUSE` (pi failed `response`, no settle), `FAKE_EOF_ABORT` (pi: exit at
EOF mid-step without `agent_end`), `FAKE_CLOSE_STDIN` (closes fd 0 early: EPIPE),
`FAKE_IGNORE_EOF` (stays alive after EOF: grace kill). The `.mjs` is outside the `.ts` count; keep
it under about 25 lines.

Cases (pp-run.test.ts, threads.test.ts, extension.test.ts, reports/view tests):

1. **read:** message queued during a step → `.read`, no `unread`, `› coordinator` row.
2. **two messages** in one tick → one delivery, name order; in two ticks → two receipts, both `.read`.
3. **unread:** `FAKE_STDIN_IGNORE` → after one more settle the inbox closes, `unread` has it, report line.
4. **late after settle:** pp_send after `inbox.closed` → "ending", no file left behind.
5. **message at settle:** `.txt` present when settle is seen → delivered, second settle, both answers.
6. **killed:** deadline with a queued message → `timedOut`, `unread`; stop marker → "stopped …" plus `unread`.
7. **lost:** wrapper killed after `.sent` → sweepLost's finish lists it unread.
8. **grace:** `FAKE_IGNORE_EOF` after a completed answer → killed after the grace, result is the
   parsed answer, not "deadline reached" (grace shortened via a spec field as `graceMs` is).
9. **refused pi prompt:** settles at once, `result.error` is the response's error.
10. **EPIPE:** `FAKE_CLOSE_STDIN` then a delivery → wrapper writes a normal result.
11. **setup reading stdin:** setup `read x` does not swallow the prompt.
12. **research thread:** live pi argv with `--no-context-files`; claude with the env prefix.
13. **host turn:** argv in print mode, no `live`, no inbox; pp_send refused naming the host.
14. **120 kB prompt:** accepted for a live local pi/claude turn (prompt over stdin); refused for a
    host turn and for codex/opencode.
15. **refusals:** codex, old turn without `live`, `timeout` given, NUL.

Phase 2 (opencode) adds a tiny fake server in the fake agent (`FAKE_OC=1`: listens on
127.0.0.1 port 0, prints the `listening on` line, checks basic auth, keeps an inbox, drops items
after `FAKE_STEP_MS`). Cases: read (gone from the inbox), leftover at `run-exit` is `DELETE`d and
unread, empty password refused, wrapper dead before `server-done` (script exits after the cap).

### 6.2 Real smoke runs per phase (manual, temp dirs, report in the PR)

Phase 1, pi and claude each: start; resume; mid-turn read; late message after settle; deadline
kill; `pp_stop`; setup with `npm ci`; provider error; expired login; research thread; claude
background task; pi with the documented MCP opt-in `agentArgs`; 120 kB prompt. Already done in
t182: pi start/steer/settle/EOF/resume, pi provider error, pi research + `-e builtin:mcp`, claude
research + setup + mcp-config + steer, claude `--resume` under stream-json. Phase 2 (opencode): start, resume with a pp `ses_` id, mid-turn read, late message (cancelled and
unread), deadline kill and `pp_stop` (server dies too), wrapper killed before `server-done`.
Phase 3 (agy): start,
resume (`session/load` of an old `-p` conversation), mid-turn read, late message, model and thinking
via `set_config_option`, EOF, deadline kill and `pp_stop`, `agentArgs` with `--settings` (dropped,
turn starts), and the MCP probe of §7.2 risk 1 (read-only `list_spaces` only).

## 7. Phases, risks, reopen conditions

### 7.1 Phases

| Phase | Scope | Source | Tests | Gate |
|---|---|---|---|---|
| 1 | pi + claude + common (§5) | ~120 | ~125 | operator start (D1); run it for a few days before phase 2 |
| 2 | opencode private serve + HTTP steer, inbox receipts, shutdown order. **Built in t196: about 71 source / 62 test lines** (3,000 / 2,341), over the budget; also empties the server's inbox before `run` (design decision 46) | ~45 | ~40 | phase 1 in daily use |
| 3 | agy ACP: ~15-line JSON-RPC `request` helper, client sequence, parser (last `session/prompt` `result`), viewer branch, argv without `--settings`. **Built in t199: about 99 source / 67 test lines** (3,099 / 2,408), over the budget (design decision 47) | ~53 | ~50 | phase 2 shipped; budget approved 2026-12-07 |
| — | codex app-server, Rex hosts (~20 / ~25) | — | — | §7.3 |
| — | potok fixes, items 22-26 (§5), own PR | ~14 | ~33 | any time before the §8 extraction |
| **Total 1-3 + fixes** | | **~232** → ~2,968, within the approved 2,970 | **~248** → ~2,327, within the approved 2,330 | budget approved 2026-12-07 (D6) |

Each phase is one PR with the design.md update and its design.md §8 decision. The phase 1 PR also says in
design.md which `agents.ts` and `proc.ts` parts are print-mode only (shareable, §8) and which are
live only.

### 7.2 Risks, highest first

1. **agy threads can reach the operator's MCP servers (accepted, D2; applies since phase 3, t199).**
   Under `agy acp`, `permissions.deny` is ignored
   ([agy #1966](https://github.com/google-antigravity/antigravity-cli/issues/1966), open; reproduced
   on agy 1.5.25, the issue reports permission rules not applied on 1.5.18 to 1.5.24). Both pp's
   default `mcp(*)` deny and the deny in `pp.json` `agentArgs` are no-ops. Every MCP server enabled
   in agy is reachable by an unattended agy thread: on this machine `gsnote` (the operator's personal
   notes) and `memory`, **including `delete_memory`**. A prompt injection or a model mistake can
   read, write or delete there. Checked with a read-only `list_spaces` call; the other tools are
   inferred from the same path. This is an exception to design §8 decision 7, for local agy threads
   only (host turns stay in print mode, where the deny holds). Mitigations:
   - Retest on every agy upgrade: does a deny now work under `agy acp`?
   - To remove the risk, `agy mcp disable <server>`. It is global (the operator's own agy loses the
     server too, and so does the memory opt-in); not yet verified under ACP.
2. **Every pi and claude turn changes run mode**, steered or not. A missed settle (parser drift
   after an agent upgrade, an unanswered extension dialog) holds a cap slot until the deadline.
   Mitigation: items 1, 3, 11; per-agent settle tests; the smoke list; pin versions (AGENTS.md).
3. **Wrapper death now ends a pi turn** (EOF aborts it; claude finishes). Mitigation: item 3 and
   item 2 keep the wrapper alive; the turn reports as lost with its partial output.
4. **The 60 s grace cuts a claude background task** that outlives it (today: the deadline). The
   thread prompt already forbids background tasks; the parsed first `result` stands.
5. **Latency is next step**, not now; said in every tool result.
6. **opencode's HTTP API** (phase 2) is partly experimental; a version bump can move it.
7. **Budget:** phases 1-3 ended at 3,099 source / 2,408 test lines, over the approved 2,970 / 2,330 (going over allowed by the operator, 2026-12-07; design decisions 46, 47).

### 7.3 Reopen conditions and the spike each needs

- **codex app-server (D3).** Reopen when the operator wants codex steering. Spike: (a) obedience:
  gpt-6-luna ignored an accepted steer twice (in context, not acted on); show a model acting on it,
  including a steer that arrives during the final answer; (b) config exposure: app-server has no
  `--ignore-user-config`. Isolation needs `--disable hooks --disable plugins --disable apps
  -c 'notify=[]'` and `-c mcp_servers.<n>.enabled=false` per server name from `codex mcp list --json`
  each turn (`-c mcp_servers={}` does not work); `thread/start` with full access writes
  `trust_level = "trusted"` for each untrusted repo root into `~/.codex/config.toml` and no flag
  stops it. Operator picks: accept trust line + disable-by-name, or a pp-owned `CODEX_HOME` with the
  login linked (needs an exception to the credentials rule). Also: reject server-to-client requests,
  a kill fallback for EOF, 14-27 s slower thread start, a second parser and viewer branch. ~40-55 / ~50.
- **opencode (D4).** Not a reopen: built in phase 2 (t196). Its smoke runs: both env switches reach `serve`
  (it inherits the script's env); the `trap` killed the server when `sh` alone got SIGTERM while waiting, but
  while `run` is in the foreground `sh` defers the trap until `run` exits, so a kill relies on the group kill.
- **agy MCP deny (D2).** Not a reopen of the transport. When
  [#1966](https://github.com/google-antigravity/antigravity-cli/issues/1966) is fixed, re-check
  whether the deny works under `agy acp`; until then §7.2 risk 1 stands.
- **Rex host threads (D5).** Reopen when a host thread needs a mid-turn message. Spike: `rex cp`
  into `turns/<n>/inbox.incoming/`, a `remote send` op that renames into `inbox/` on the host and
  answers queued/ending; an old host answers "unknown op". Hosts then need `live` in their pp-run. ~20 / ~25.

## 8. Shared agent module: constraints from potok

The shared module is [`@gscode1/agent-adapters`](https://github.com/gscode1/agent-adapters), extracted
from potok and this tree. pi-projects uses 0.2.0, pinned exactly, since #347 (design.md §3.3 and
decision 49). The package owns the mechanics, pi-projects the policy (agent-adapters design §3 and
§8 items 3, 7, 8 and 13). §8.2 and §8.3 are the history that led there.

### 8.1 Seam rules

- `parse(out)` is the package's, a pure function of the stream text matched per line; it reads ACP
  too. Live running state (offsets, deliveries, request ids, supersede and settle) stays in pp-run and
  is never mixed into `parse`.
- Live protocol code: the stdin codec (`live.line`, `read`, `settled`) and the ACP request builders
  and agy's config options are the package's; the ACP client, opencode's serve script, its argv (the
  prompt after `--`) and its HTTP client are pi-projects'.
- Success is decided from the final event, never the exit code alone, by the package's `decide()`: a
  finished answer stands after a kill, and opencode's needs exit 0. Causes only pi-projects knows (the
  stop marker, a failed setup, a lost wrapper) wrap it in `finish()`.
- Policy (permissions, tool lists, MCP, hooks, settings, context files) is `args`/`env` from
  `agents.ts`; the package passes it through. pi-projects itself drops `--settings` from a local agy
  turn's args: `agy acp` refuses it, and under ACP no MCP deny holds (agy #1966, accepted, §7.2).
- What pi-projects needs and the package lacks goes to the package as an issue and lands along one of
  its seams (agent-adapters design §6), not as a local patch.

### 8.2 Fixes potok found, checked against this tree (83cc9b0)

potok's own SIGHUP and EPIPE work is still on its branch `31-agent-fixes`, not on its `main`
(2026-12-07): do not assume it is upstream.

- **Pid reuse on kill: fixed in #328 (2026-12-07).** Both kill paths, `stopThread` and `sweepLost`'s
  deadline kill of an orphaned agent, now need a recorded, matching start time (`isProvenProcess`,
  item 22). Before, they relied on `isSameProcess`, which trusts the pid alone when no start was
  recorded or `ps` fails; it still does, for "still running?". The other `killTree` calls (pp-run's
  deadline, `runWatch`) target their own child.
- **pi's unknown-session warning: fixed in #328 (2026-12-07).** pi 1.8.0 prints
  `Warning: No project session found with id '<id>'; creating a new session with that id.` on stderr
  and runs on, also on **every first turn**. So it is an error only on a follow-up turn
  (`Parsed.newSession` with `RunSpec.resume`, item 23). claude and opencode have a similar hole by
  construction (their argv creates a missing session: `claudeSessionExists`, `--session`); item 23
  does not cover them.
- **SIGHUP: verified, not a gap (2026-12-07); no handler.** `spawnWrapper` spawns `detached: true`,
  which is `setsid`: the wrapper has its own session and no controlling terminal, and the agent is
  detached again. A closed pane sends neither a SIGHUP. potok needs the handler because it runs in its
  caller's session. An explicit `kill -HUP` of the wrapper is an ordinary lost turn. Item 24's test is
  still open.
- **stdout EPIPE: verified, not a gap (2026-12-07); no pipe writer to handle.** No source file calls
  `process.stdout.write`; the wrapper's and the agent's stdout are files; the CLI prints with
  `console.log`, which ignores a closed pipe. The rule for the shared module: it writes nothing to
  stdout, and a caller that does must not let EPIPE replace its last stderr line (item 25). Item 2 is
  a different EPIPE (agent stdin).

### 8.3 Facts potok verified (2026-12-07): reuse, do not re-spike

These are potok's evidence, dated 2026-12-07. The CLI runs were not rerun here.

- claude 2.1.337: an unknown model ends with `subtype: "success"` and `is_error: true`. Decide by
  `is_error` (the package's parser does; its message is the result text).
- claude `--json-schema`: the answer arrives in `result.structured_output`; take it from the last
  `result` that has one, since a follow-up `result` has none. `--resume <id> --tools ""` keeps the
  `StructuredOutput` tool.
- claude's Bash refuses a plain `sleep`, so real kill tests use a Python sleep.
- claude runs each Bash command in its own process group (`treeGroups` already covers it).
- pi 1.8.0 reads a piped stdin as the prompt (outside `--mode rpc`).
- Untrusted repo config: claude needs `--settings '{"disableAllHooks":true}'`, because project and
  local settings load hooks that run shell; pi `--no-approve` ignores project files. pp threads pass
  both; this is argv, so it stays per tool.

### 8.4 Process

- Anything later copied between these repos gets a `// from <repo> <file>` comment.
- When phase 1 merges, design.md names the print-mode-only and live-only parts (§7.1).
- The AGENTS.md rules stay: one design page, the budget (D6), tests without a real clock.

## 9. Not verified

Compaction during a steer (any agent); claude several deliveries across steps; agy ACP
EOF mid-turn, supersede after `session/load`, the MCP probe of §6.2 under phase 3, `agy mcp disable` under ACP; the 60 s grace value against real agents; every line estimate.
agy `set_config_option` and the usage fields were checked in t199.
