#!/bin/sh
# Installs the packed tarball into a clean prefix and runs the CLI there. Catches the CLI importing
# optional peers (pi-tui, typebox) that a global install does not have (#t128).
set -eu
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
npm pack --pack-destination "$tmp" >/dev/null
npm i -g --prefix "$tmp/prefix" "$tmp"/*.tgz >/dev/null
bin="$tmp/prefix/bin/pi-projects"
"$bin" | grep -q '^usage: pi-projects'
git init -q -b main "$tmp/repo"
git -C "$tmp/repo" -c user.name=ci -c user.email=ci@example.com commit -q --allow-empty -m init
(cd "$tmp/repo" && "$bin" init --base main >/dev/null)
test -d "$tmp/repo/.pp"
echo "smoke-pack ok"
