#!/bin/sh
# Put the demo project (/tmp/ppdemo/pi-projects, see demo.tape) back to a fresh state:
# close the demo PRs (and issues they close), delete their remote branches, drop threads,
# worktrees and local branches. Demo branches = those checked out in the demo's worktrees
# (workers sometimes rename pp/t<n>-* branches) plus remote pp/t1..t59-*. The real project's workers use higher thread numbers: never touch those.
set -e
R=gscode1/pi-projects
D=/tmp/ppdemo/pi-projects
cd "$D"
branches=$( (git worktree list --porcelain | sed -n 's|^branch refs/heads/||p'; git ls-remote --heads origin 'pp/t[0-9]-*' 'pp/t[1-5][0-9]-*' | sed 's|.*refs/heads/||') | sort -u)
for b in $branches; do
  for n in $(gh pr list --repo $R --head "$b" --state open --json number --jq '.[].number'); do
    for i in $(gh pr view "$n" --repo $R --json closingIssuesReferences --jq '.closingIssuesReferences[].number'); do
      gh issue close "$i" --repo $R --reason "not planned" --comment "demo recording test" >/dev/null
    done
    gh pr close "$n" --repo $R --comment "demo recording test" >/dev/null
  done
  git push -q origin --delete "$b" 2>/dev/null || true
done
# threads/.ids stays: thread numbers keep rising, so a new take never reuses a branch name
# that has a closed PR (the footer would show that PR's dot too).
find .pp/threads -mindepth 1 -maxdepth 1 ! -name .ids -exec rm -rf {} + 2>/dev/null || true
rm -rf .pp/wakes .pp/NOW.md .pp/coordinator.lock* /tmp/ppdemo/worktrees
git worktree prune
for b in $(git for-each-ref --format '%(refname:short)' refs/heads | grep -v '^main$' || true); do git branch -q -D "$b"; done
rm -rf .pp/memory/* && printf '# Memory\n\nOne line per lasting fact; details in memory/<topic>.md.\n' > .pp/MEMORY.md
git fetch -q --prune origin && git checkout -q --detach origin/main
