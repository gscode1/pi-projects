# AGENTS.md

## Project

pi-projects: one person, one *project*, one long-running coordinator chat. The coordinator is an ordinary interactive pi 1.8.0 session (usually in a Rex pane) with the `pp` extension loaded. It delegates goals to *threads*. A thread is a goal worked on by a coding *agent* (pi, Claude Code, agy, opencode or Codex) with its own session id and git worktree. Each *turn* is one detached headless CLI run that resumes the agent's own session, writes `result.json` and exits. The extension polls for finished turns and due wakes and wakes the coordinator. There is no daemon and no database; the project home is plain files. Stack: TypeScript (Node). License: MIT.

Status: built and in use: pi, claude, agy, opencode and codex agents. `docs/design.md` is the one design page; read it first. Use its terms in code (project home, coordinator, thread, turn, agent, wake, `pp.json`, `pp-run`). Do not invent synonyms.

The previous attempt is `gscode1/pi-projects-old`. It is a reference for ideas and wording only. Do not copy its architecture (`projectd`, the SQLite store, RPC children, cards) or its process.

## Keep it small

- Size budget: about 2,770 lines of source and about 2,530 lines of tests (`docs/design.md` §6; the pinned `@gscode1/agent-adapters` does not count). Exceeding it needs an explicit operator decision.
- Only the guarantees in `docs/design.md` §4 are enforced in code. Everything else is prompt guidance in the coordinator's `AGENTS.md` and the extension's system-prompt addition. Before adding a code-enforced rule, a state, a file format or a tool, ask whether a sentence of guidance would do.
- One design page and a short decision list at its end (§8). No separate decision log, no multi-round adversarial reviews.
- No abstraction with only one implementation. Agent adapters are `@gscode1/agent-adapters`' plain table (pinned exactly); pi-projects adds only policy args (`src/agents.ts`). A gap in the package is an issue there, not a local patch.
- Code copied from pi-tick is marked `// from pi-tick <file>` and counts toward the budget.

## Toolchain

- Pin pi exactly (`@earendil-works/pi-coding-agent` 1.8.0) and any packages it pulls in. Upgrade only on purpose, and rerun the agent smoke runs when you do.
- The check command is `npm run check` (type-check of `src/` and `test/`, then `node --test`). Tests are TypeScript run directly by Node (type stripping); `npm run build` emits `dist/`.
- CI (`.github/workflows/ci.yml`) runs on every pull request. A `changes` job diffs the PR against its base. If any file outside `docs/`, `.pp/` and `*.md` changed (source, tests, package files, scripts, the workflows), the `test` matrix runs `npm ci`, `npm run check` and `scripts/smoke-pack.sh` (which builds) on Linux and macOS. A doc-only PR skips the matrix and does not wait for a macOS runner. The `check` job always reports and passes when `test` passed or was skipped, so it is the one check name to require or watch. A new push cancels the PR's running checks.
- Tests use a fake agent script, temp dirs and no real clock dependency for deadlines. They must not depend on run order, fixed ports or paths outside a temp dir. Every test has a timeout.
- Never run tests against a real project home or against `~/.pi/agent`.

## Git workflow

- Start every change from a GitHub issue (reuse one if it exists: `gh issue list --state all --search "<words>"`). Name the branch `<issue-number>-<slug>`.
- One worktree per change from a fresh `origin/main`: `git fetch && git worktree add ../worktrees/pi-projects-<topic> -b <topic> origin/main`. The main checkout stays on `main` and gets no commits.
- Small commits, one logical change each, imperative subjects. No WIP or fixup commits in a PR.
- Push explicitly (`git push -u origin <topic>`) and open the PR with `gh pr create --fill`. The body has `Closes #<n>.`, what changed, why, and which checks ran.
- Then run `gh pr checks <n> --watch`. If a check fails, fix it, push and watch again. Report the final CI result.
- Merge only after checks pass: `gh pr merge --squash --delete-branch <n>`. Then pull `main`, remove the worktree and the local branch.
- Never force-push `main`, rewrite shared history, or bypass checks.

## Coding rules

- Strict TypeScript, no `any`. Small modules. Match the existing style. Comments explain why, not what.
- If code and `docs/design.md` disagree, fix one of them in the same PR.
- Never delete or skip a failing test to get green.

## Secrets

- Never commit `.env` files, keys, tokens, credentials or `auth.json`. Never print or log secret values.
- Thread agents use their own logins. Do not copy credentials into thread folders, logs or `result.json`.

## Working as an AI agent

- Plan, implement, then verify: run the checks and read the diff before you report done.
- A subagent's report is not proof. Verify it yourself.
- Stop and ask before any irreversible action, or when a request contradicts `docs/design.md`.
