# Plan: mid-turn `pp_send` for all five agents (t177)

Status: proposal for review. No source changed. Once approved, the parts that ship go into
`docs/design.md` (§3.2 `pp_send`, §3.3 flags table, §8 decision) and this file is deleted
(AGENTS.md: one design page). Builds on t175 (`.pp/memory/steer-pp-send.md`) and t176
(`.pp/memory/steering.md`).

## 0. Summary

| Agent | Transport for a running turn | When the agent reads it | New adapter? | Evidence |
|---|---|---|---|---|
| pi 1.8.0 | `pi --mode rpc`; stdin line `{"type":"prompt","message":…,"streamingBehavior":"steer"}` | after the current tool batch, before the next model call | no, argv + stdin | t175 real run |
| claude 2.1.337 | `claude -p --input-format stream-json --replay-user-messages`; stdin line `{"type":"user","message":{"role":"user","content":…}}` | after the current tool result | no, argv + stdin | t175 run; t177 run with 2 messages |
| opencode 2.4.4 | `opencode serve` (pp-run's own, 127.0.0.1, random port, per-turn password) + `opencode run --server <url>`; HTTP `POST /api/session/<id>/prompt {"text":…,"delivery":"steer","resume":false}` | before the next model call, even mid-work | argv becomes a 3-line `sh -c`; HTTP send | t177 real run |
| codex 0.174.0 | `codex app-server` (stdio JSON-RPC) driven by pp-run; `turn/steer {threadId, expectedTurnId, input}` | added to the running turn at once; the model sees it at its next call | **yes**: protocol client + new parser | t177 real run |
| agy 1.5.25 | **true mid-turn:** `agy acp` (stdio JSON-RPC, ACP); a second `session/prompt` supersedes the running one. **Fallback:** `--input-format stream-json`, next turn in the same process | ACP: after the current tool; stream-json: after the current turn | ACP: **yes**; stream-json: no | t177 real runs (both) |

All five can take a message during a running turn. Only agy's cheap route is not mid-turn.
None of the routes can change a model request already in flight or interrupt a running tool;
"mid-turn" always means "before the next model call".

## 1. What was run (t177, 2026-12-07, temp dirs under /tmp/t177)

Same probe as t175: the first message asks for `sleep N; echo step1done`, a correction
("also include the word BANANA") is sent while the command runs.

- **opencode.** `opencode run` has no input channel, and `--standalone` runs a private
  `opencode serve --stdio --port 0` that listens on a random localhost port with its own
  password (it ignored `OPENCODE_SERVER_PASSWORD` and `OPENCODE_PASSWORD`: 401). The hidden
  `opencode serve --hostname 127.0.0.1 --port 0` prints `server listening on http://127.0.0.1:<port>`
  and takes its password from `OPENCODE_SERVER_PASSWORD` (basic auth, user `opencode`).
  Its OpenAPI (`GET /openapi.json`) has `session.prompt` with `delivery: "steer" | "queue"`
  ("steer delivers before the agent's next model call, even mid-work"; default steer),
  `resume: false` ("adds the message to the inbox without starting the agent"),
  `GET/DELETE /api/session/<id>/inbox[/<item>]`, `session.interrupt`.
  Run: `opencode run --server <url> --auto --format json -- <prompt>`, then 5 s later
  `POST …/prompt {"delivery":"steer"}` (and again with `"resume":false`). Both: the inbox
  held the item during the tool call; after the tool result it moved to the messages as a
  user message; same `run`, final text `step1done BANANA`, exit 0. A message posted with
  `resume:false` after the run ended stayed in the inbox (no new run) and `DELETE` removed it.
- **codex.** `codex queue --thread <id> --message …` while `codex exec` ran: "Queued message
  … for thread …", but the running exec ignored it (final `step1done`). The next
  `codex exec resume <id>` saw it, so `queue` is next-turn only. `codex app-server` (stdio):
  `initialize`, `initialized`, `thread/start`, `turn/start`, then `turn/steer` 6 s in:
  response `{turnId}`, an `item/started userMessage` with the text at once, the command kept
  running, the turn completed with `agentMessage "step1done BANANA"`. A `turn/steer` after
  `turn/completed` returns error `-32600 "no active turn to steer"`. `thread/resume` of a
  session created by `codex exec` works. The server exits 0 on stdin EOF.
  `codex exec --remote unix://<sock>` against `app-server --listen unix://…` also works and
  prints the same JSONL as `exec`, but it refuses `--dangerously-bypass…`/`--skip-git-repo-check`
  (they must be set on the server), and steering still needs a second client.
- **agy.** stream-json input accepts only `event: "user"` (`steer`, `interrupt`, `queue`,
  `cancel`, `user_input` are "ignored"; `control_request` is "not supported yet").
  With two short commands (agy backgrounds a command that runs over 10 s, which confounded
  the t175 probe), the correction sent during the first command was not read in that turn:
  first `result` `stepA stepB`, then a `user_input` step and a second `result`
  `stepA stepB BANANA`. So stream-json is next-turn only (t175 confirmed).
  `agy acp --dangerously-skip-permissions`: `initialize`, `session/new`, `session/prompt`,
  and a second `session/prompt` 2 s after the first tool call: the first prompt's request
  returned `stopReason: end_turn` at once, the running command was not cancelled, the agent
  went on with the second command under the second prompt and answered `stepA stepB BANANA`.
  `session/load` resumed a conversation made by `agy -p`. Model and thinking are ACP
  `configOptions` (`model`, `thought_level`), set with `session/set_config_option`.
- **claude.** Two messages 1 s apart during a 12 s command: both replayed as user strings
  right after the tool result, one `result` (`num_turns: 2`) `step1done BANANA CHERRY`.
- **pi.** Not re-run (t175 did; the Anthropic key is capped until 2027-01-01).

Side findings, not part of this plan:
- `opencode run --session ses_<32 hex>` (pp's id format) on opencode's free models fails
  with `provider.free-limit` while an opencode-assigned id works (standalone and server).
  Paid providers are not affected (the Anthropic run got past it). Worth an issue.
- `codex app-server` with `sandbox: "danger-full-access"` wrote
  `[projects."<cwd>"] trust_level = "trusted"` into the operator's `~/.codex/config.toml`
  (removed again after the test). See risk R3.

## 2. Wiring

### 2.1 Common part (all agents)

- **Inbox.** `pp_send` on a thread with a running turn writes
  `turns/<n>/inbox/<ms>-<pid>-<counter>.txt` (temp file in the turn dir + `rename`, atomic).
  ENOENT on the rename means the wrapper already closed the inbox: the turn is ending.
- **pp-run** gets the agent's stdin as a pipe (`stdio: ["pipe", out, out]`). stdout stays a
  file descriptor on `out.jsonl`, so the agent's output does not depend on the wrapper.
  The existing 250 ms timer also
  1. reads new complete lines of `out.jsonl` from a saved offset and hands each event to the
     adapter (`settled`, `read`, and JSON-RPC responses for codex/agy-ACP);
  2. joins all inbox files present at that tick, in name order, into **one** delivery
     (`The coordinator adds, during your turn:\n<m1>\n\n<m2>`), calls the adapter's `send`,
     and renames the files to `*.sent`. One delivery per tick sidesteps per-agent
     multi-message behaviour (pi's `one-at-a-time`, ACP supersede) and keeps the order.
- **End of turn.** On the adapter's settled event, when every sent delivery has been read:
  rename `inbox` to `inbox.closed`, then end the channel (close stdin; opencode: nothing,
  `run` exits by itself). A file that won the race moves with the dir and counts as unread.
  If a sent delivery is not yet read at settle, pi, claude and agy (stdin) run it as one more
  agent step in the same process and settle again; codex and opencode cannot, so it is unread.
- **Unread.** `finish()` (wrapper and the poller's lost-turn writer alike) lists inbox files
  (`inbox/` or `inbox.closed/`, `.txt` and `.sent`) minus the reads counted in `out.jsonl`
  by `adapter.reads(out)` (count based: the nth read is the nth delivery). They go into
  `result.json` as `unread: string[]` (first 200 characters each).
- **Adapter table entry** gains one optional `live` object (absent = mid-turn refused):

  ```ts
  live?: {
    when: "step" | "turn";             // for the tool result text
    start(io, o): void | Promise<void>; // send the first prompt (stdin line or RPC sequence)
    send(io, text): Promise<boolean>;   // false: the agent refused (codex "no active turn")
    settled(e: Json): boolean;
    reads(out: string): number;         // deliveries read so far
  }
  ```

  `io` is `{ write(line), request(method, params) }`; `request` writes a JSON-RPC request and
  resolves when the response with its id shows up in the tailed `out.jsonl`. This is a plain
  field in the existing table, not a new abstraction layer.

### 2.2 Per agent

- **pi:** argv `pi --mode rpc --no-extensions … --session-id <id>` (no prompt argument).
  `start`/`send`: `{"type":"prompt","message":…,"streamingBehavior":"steer"}` (never `steer`:
  lost after settle, t175). `settled`: `agent_settled`. `reads`: `message_end` with role user,
  minus 1 for the first prompt. The parser ignores rpc `response` records already.
- **claude:** argv adds `--input-format stream-json --replay-user-messages`, drops
  `-- <prompt>`. `send`: user line. `settled`: `result`. `reads`: replayed `user` lines whose
  content is a string, minus 1. The parser already joins several `result`s.
- **opencode:** argv `sh -c` (3 lines): start `opencode serve --hostname 127.0.0.1 --port 0`
  with output to `turns/<n>/server.txt`, wait until it has the `listening on` line (30 s cap),
  run `opencode run --server <url> --auto --format json --session <id> -- <prompt>`, kill the
  server, exit with `run`'s code. `OPENCODE_SERVER_PASSWORD` is a random value pp-run puts in
  the env (never on disk or in argv). The server is a child of `sh`, so `killTree` covers it.
  `send`: `fetch POST <url>/api/session/<id>/prompt {"text","delivery":"steer","resume":false}`.
  `reads`: not visible in `run`'s output; pp-run asks `GET …/inbox` on the tick after a send
  (delivered = gone from the inbox). `settled`: a `step_finish` whose reason is not
  `tool-calls` (the parser's existing end rule); it comes before `run` exits and `sh` kills
  the server, so pp-run can still `DELETE` leftover inbox items there and report them unread. `--standalone` goes away; the reason for it (the shared
  background service escapes the kill) holds for the private `serve` too.
- **codex:** argv `codex app-server --disable hooks -c 'mcp_servers={}' …` (see R3: there is
  no `--ignore-user-config` on app-server). `start`: `initialize`, `initialized`,
  `thread/start {cwd, approvalPolicy:"never", sandbox:"danger-full-access", model, config}`
  or `thread/resume {threadId,…}`, then `turn/start {threadId, input, effort}`; keep the
  thread id (session id) and turn id. `send`: `turn/steer {threadId, expectedTurnId, input}`;
  an error means unread. `settled`: `turn/completed`. `reads`: successful steer responses.
  New parser: `item/completed` `agentMessage` text, `turn/completed` status/error,
  `thread/tokenUsage/updated` for usage. The viewer gets a codex app-server branch; old
  turns keep the exec format, so the viewer keeps both branches.
- **agy (recommended: ACP):** argv `agy acp --dangerously-skip-permissions`. `start`:
  `initialize`, `session/new {cwd, mcpServers: []}` or `session/load`,
  `session/set_config_option` for model and thinking, `session/prompt`. `send`: another
  `session/prompt` (supersedes; the earlier request answers `end_turn`). `settled`: the
  response to the *last* `session/prompt`. `reads`: prompts after the first whose request
  got a response. New parser for `session/update` (`agent_message_chunk`, `tool_call`) and
  the prompt response's `usage`. **Fallback (stream-json):** argv `-p "" --input-format
  stream-json`, `send`: `{"event":"user",…}`, `settled`: `result`, `reads`: `user_input`
  steps minus 1; the parser takes the last `result` and sums usage. `when: "turn"`.

## 3. `pp_send` API

- **Signature unchanged:** `pp_send(thread, message, timeout?)`. While a turn runs the
  message is queued into it by default; no flag. Description: "Start the thread's next turn
  with this message; the agent resumes its session. While a turn runs, the message is
  handed to it and read before its next step. Refused at the cap." Rationale: today the
  call just fails, and the coordinator's only other move is pp_stop + resend. Open question
  Q2 for an explicit `now: true` instead.
- **Guide sentence** (`pp_guide`): "pp_send to a running thread adds to its current goal
  (a correction or detail); a new goal waits for the report."
- **Order:** FIFO by file name; messages present at one tick go as one delivery.
- **timeout:** refused while a turn runs ("timeout only applies to a new turn; the running
  turn keeps its deadline"). No per-message timeout: an unread message is reported at turn
  end, which is bounded by the turn's deadline.
- **What the agent sees:** `The coordinator adds, during your turn:\n<message>`. No report
  reminder (the turn's prompt has it).
- **Tool results** (one line):
  - queued: `t3 turn 4 is running; message queued, read before its next step. Its report says if it was not read.` (agy stream-json: "after its current turn")
  - ending: `t3 turn 4 is ending; not delivered. pp_send it again after its report.`
  - unsupported (an agent without `live`, or a phase not shipped): today's refusal, plus
    "or pp_stop it and pp_send after its report".
  - host thread before phase 5: the same refusal naming the host.
- **Report:** when `result.unread` is non-empty, the report adds
  `1 mid-turn message was not read (turn ended first): "<first 100 chars>"; pp_send it again if still needed.`
  Not a failure. Killed, lost, crashed and stopped turns use the same line, since the inbox
  outlives the process. Guarantee 3 (no silent stop) covers it with no new state.
- **Visible:** the viewer and `pp_read` show a read message as `› coordinator: <text>`.

## 4. Failure and edge cases

- **Written as the turn ends:** three outcomes, all reported: the rename hits ENOENT
  (refused, "ending"); the file moved with `inbox.closed` (unread); it was sent but not read
  before settle (pi/claude/agy run it as one more step; codex steer errors, opencode leaves
  it in its inbox: unread).
- **Agent ignores stdin or never settles** (parse miss, hang after the answer): the deadline
  still kills it; messages stay unread and are reported. Option: close stdin when the
  process is quiet for N minutes after a final-looking event (not proposed for phase 1).
- **Wrapper dies:** stdin hits EOF. claude exits 0 on EOF after its `result` (t175), and
  codex app-server exits 0 on EOF when idle (t177); EOF *mid-turn* is **not verified** for
  any agent (it may stop the agent at once, ending the turn early). The sweep writes the result with `unread` as today. Today an agent survives its
  wrapper, so this is a small regression in a rare case.
- **EPIPE** on a write after the agent exited: caught; the delivery stays unread.
- **Rex host threads:** refused until phase 5. Then: `rex cp` the file into
  `<host home>/…/turns/<n>/inbox.incoming/`, then `remote send <turn dir>` renames it into
  `inbox/` on the host (atomic there) and answers queued/ending. `unread` comes back in the
  pulled `result.json`. Delivery is up to one Rex call late (seconds).
- **Research threads (no worktree):** no difference; pi and claude are the only agents
  allowed there, and the inbox lives in the turn dir, not the worktree.
- **pp_stop:** unchanged (kills the tree); queued messages are reported unread with
  "stopped by the coordinator". A stop is the right tool for "abandon what you're doing".
  pi rpc `abort`, ACP `session/cancel`, codex `turn/interrupt` and opencode
  `session.interrupt` exist but are not used (a graceful stop could keep the partial
  answer; later, if wanted).
- **Compaction:** pi polls the steering queue after compaction (t176); claude, codex and
  opencode compact inside the agent's own loop. Not tested for any agent.
- **Coordinator/pi restart:** nothing in memory: the inbox is files and pp-run is detached.
  A `pp_send` after restart sees the turn as running and queues normally.
- **Host (machine) restart:** the turn is lost as today; its inbox files are listed unread.
- **Setup command:** the agent's stdin is the `sh -c` setup wrapper's until `exec`; setup
  commands must not read stdin (`npm ci` doesn't). pp-run sends the first prompt only after
  the `setup-done` marker exists. Messages queued during setup wait in the inbox.
- **E2BIG:** pi, claude, codex and agy (either route) get the prompt over stdin, so the
  120 kB check stays only for opencode (argv).

## 5. Phases

Each phase is one PR, approved and budgeted on its own. The end state is all five agents on
local and host threads.

1. **pi + claude** and the common machinery (inbox, stdin pipe, tail, settle/close, unread,
   report line, viewer rows, `queueMessage`, design.md). Every pi and claude turn switches to
   rpc / stream-json input (there is no knowing in advance which turns get a message).
   Real smoke runs: start, resume, mid-turn read, late message, deadline kill, setup.
2. **opencode:** private `serve` + `run --server`, HTTP send, inbox check and cancel.
   Smoke: start, resume (`--session`), mid-turn, late, kill (server must die too).
3. **agy:** a short spike first: does `agy acp` honour the MCP deny (it has no `--settings`
   flag; R4) and a model/thinking change via `set_config_option`; how it behaves on EOF.
   If yes, ACP; if not, stream-json next-turn (`when: "turn"`), clearly labelled.
4. **codex:** a short spike first on config isolation (R3: hooks, MCP servers, plugins,
   `notify`, the trust write). Then the app-server adapter. If isolation cannot be had,
   stop and ask (the alternative, a separate `CODEX_HOME` with the login linked in, puts a
   credential link in a thread folder, which AGENTS.md forbids).
5. **Rex host threads:** `remote send` op.

## 6. Cost and risks

Source is at 2,736 of about 2,740 (design.md §6, decision 43); tests at 2,079 of 2,080.
Every phase needs a raise.

| Phase | Source lines | Test lines | Where |
|---|---|---|---|
| 1 pi + claude + common | ~95 | ~90 | pp-run ~45, agents ~14, threads ~16, extension ~6, home ~3, reports ~3, view ~4, guide ~2; tests: fake agent stdin modes (pi rpc, claude stream-json), pp-run read/late/ending/killed/lost, threads queue, adapters |
| 2 opencode | ~25 | ~40 | argv sh, fetch send, inbox check/cancel; fake agent gets a tiny HTTP mode |
| 3 agy ACP | ~50, incl. the ~15-line JSON-RPC `request` helper (stream-json fallback instead: ~6) | ~50 (fallback ~10) | client sequence, parser rewrite, viewer branch |
| 4 codex app-server | ~40 (+15 if it lands before agy ACP and brings the helper) | ~50 | client sequence, parser for app-server events, viewer branch, isolation flags |
| 5 Rex hosts | ~20 | ~25 | `remote send` op, local caller |
| **Total** | **~230** (agy fallback: ~200) | **~255** | source ~2,970, tests ~2,335 |

Risks, highest first:

- **R1. Scope versus the design's premise.** §2 rejects pi-projects-old's long-lived RPC
  children. This stays one detached run per turn, but pp-run becomes a protocol client for
  codex and agy (stdin pipe, request/response matching, a private opencode server). That is
  the weight §2 warns about; about +8 % source. The cheapest honest alternative per agent is
  in Q1.
- **R2. A changed run mode for every turn, steered or not.** pi `--mode rpc`, claude
  stream-json input, codex app-server and agy ACP replace the proven print modes. Exit
  codes, error results, setup, deadline kill and resume must be re-checked per agent with
  real smoke runs (pi's print-mode error handling is already in pp's parser).
- **R3. codex app-server has no `--ignore-user-config`.** In the test it ran the operator's
  hooks (`hook/started`), loaded its config warnings and plugins, took 19-27 s to start a
  thread, and wrote a trust entry for the cwd into `~/.codex/config.toml`. `--disable hooks`
  and `-c mcp_servers={}` cover part of it; the trust write and plugins are open.
  Without a fix, every codex thread would add a line to the operator's config.
- **R4. agy ACP has no `--settings`**, so today's MCP deny (`mcp(*)`) may not apply; the
  ACP `mcpServers: []` is only the client's list. Unverified. Also ACP-supersede semantics
  are observed behaviour of agy 1.5.25, not a documented contract.
- **R5. Stdin lifecycle:** a missed settle event leaves the agent waiting on stdin until the
  deadline (the turn then reports as timed out although it was done). Mitigated by the
  per-agent settle tests; a quiet-timeout is the fallback.
- **R6. Wrapper death now ends a stdin-driven agent** (EOF) where it used to run on.
- **R7. opencode's HTTP API is labelled partly experimental** (`/api/experimental/…`;
  `session.prompt` and the inbox are not). An opencode upgrade could move it.
- **R8. Latency is "next step", not "now":** a 10-minute test run delays a correction by up
  to 10 minutes. The tool result says so.

## 7. Open questions for the reviewer and the operator

- **Q1.** All five with true mid-turn (~230 / ~255 lines), or stop where it is cheap:
  phases 1+2 (pi, claude, opencode: ~120 / ~130) plus agy stream-json next-turn (+6 / +10),
  with codex and Rex threads refused and pointed to pp_stop + pp_send?
- **Q2.** Default mid-turn queueing (proposed) or an explicit `pp_send(..., now: true)`?
- **Q3.** Should a message that arrives after the agent's last step run as one more step
  (pi, claude, agy do this natively) or be returned unread for every agent, for one rule?
- **Q4.** codex isolation (R3): accept partial isolation via `--disable hooks` and `-c`
  overrides, or keep codex on `exec` and refuse mid-turn for it?
- **Q5.** Is the opencode free-model failure with pp's own `ses_` ids worth a separate issue
  now (it affects today's opencode threads on free models)?

Not verified: any agent on stdin EOF mid-turn; compaction during a steer for any
agent; pi rpc with `--no-context-files`; agy ACP MCP deny and `set_config_option`; codex
app-server isolation flags and its usage events; opencode `run --server --session <pp id>`
resume on a paid model (the Anthropic key is capped); every number in §6 (estimates).
