#!/bin/sh
# Prints "ci green" once both demo PRs (branches as in reset.sh) have all their checks passed.
# demo.tape shows the output file in /pp view while hidden and waits for that line: the PR dot colour
# is not on the screen as text.
R=gscode1/pi-projects
while :; do
  n=$(gh pr list --repo $R --state open --json headRefName,statusCheckRollup --jq '[.[]
    | select(.headRefName | test("^pp/t([0-9]|[1-5][0-9])-"))
    | select((.statusCheckRollup | length) >= 2 and all(.statusCheckRollup[]; .conclusion == "SUCCESS"))] | length' 2>/dev/null)
  [ "$n" = 2 ] && break
  sleep 20
done
echo "ci green"
