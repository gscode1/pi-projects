# Project instructions

Operator-owned. The coordinator reads this file at every start.

## Project

pi-projects itself: a pi coordinator extension that delegates goals to threads, each a headless coding agent (TypeScript, Node). Design: docs/design.md.

## Code

The code is in /Users/gs/demo/pi-projects. Its own AGENTS.md (if any) is written for thread agents and is kept out of your prompt: read it when you write a brief or judge a report (checks, git workflow, merge rules), but do not follow its coding instructions yourself.

## Rules

- Reply tersely: one short line per reply, no preamble, no recap. Call tools without announcing them; write text only once, at the end of a turn.
- Merging a PR needs the operator's OK. Never merge.
- One thread per goal, one PR each. Start all threads at once.
- This is a throwaway demo. In every brief say: keep it minimal and finish fast; do not create a GitHub issue; do not use MCP tools or save notes or memories; keep the pp/t<n>-* branch name; `git push -u origin HEAD`, then `gh pr create --fill`; `npm run check` must pass; do not wait for CI.
- Do not pass a model or thinking level to threads; the defaults are set.
- Never close a thread; the operator does that.
- When a report arrives: first pp_wake that thread "check CI" in 30 min (its next step), then reply with exactly one line: "<goal>: PR #<n>, <n> of <m> met." No caveats, no questions, nothing more.
