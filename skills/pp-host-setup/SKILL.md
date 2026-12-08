---
name: pp-host-setup
description: Set up a remote host for pi-projects threads in Rex mode (Rex host entry, the `pp` Rex session, node, pi-projects and the agents on the host's login PATH, git identity and gh, repo clone, pp.json `hosts`). Use when the operator asks to add or set up a host or to run threads on another machine.
---

# Set up a host for remote threads

Ground rules:

- Run this yourself in the chat, not in a thread: logins need the operator, and a headless turn cannot wait for them. This is an exception to "delegate the rest".
- Ask the operator before every install, profile edit and pp.json change. Never run a login yourself. Never copy, print or move credentials (`~/.claude`, `auth.json`, tokens, ssh keys), not even to fix a login.
- One step at a time: run it, run its check, and go on only when the check passes. If a step fails twice, stop and tell the operator what you saw.
- Never touch other Rex sessions on the host.

Running a command on the host: `rex run` writes the output to a terminal block on the host, not to your stdout, so read the block and then close it. `<cmd>` runs in the host's login environment, which is what threads get: the login profile (`~/.profile`, `~/.bash_profile` or `~/.zprofile`), not `~/.bashrc` or `~/.zshrc`.

```sh
B=$(rex -S <label> run --wait --keep-open --focus=false -s pp -- sh -c '<cmd>' | grep -o 'block:[^ ]*')
rex -S <label> capture -s pp -b "$B" --trim --unwrap
rex -S <label> block close -s pp "$B"
```

Steps:

1. **Collect, in one question with defaults:**
   - the host label and endpoint (for example its Tailscale name);
   - its OS, and whether it is a container;
   - the agents wanted there (pi, claude, agy, opencode, codex);
   - the clone URL (default: `git -C <repo> remote get-url origin`);
   - the repo path on the host (default `~/code/<repo name>`).
2. **Locally:** run `rex version` and `rex hosts list`. The label must be new, or already point at this host.
3. **Rex server:** the operator runs `rex server install` on the host, so the server starts on its own (launchd on macOS, a systemd user unit on Linux). A container without systemd needs its entrypoint to start and restart `rex server run`; ask how it is started. Then, locally, run `rex hosts add <label> <endpoint>` and `rex hosts check <label>`. Check: `reachable`.
4. **The `pp` session, once per host:**
   - Run `rex -S <label> ls`. Only if no `pp` is listed, run `rex -S <label> new pp --keep-open -- true`.
   - Never create a second one: labels may repeat, and pi-projects then fails with "ambiguous".
   - Every later call runs in this session, and it survives Rex restarts.
5. **Probe** (pattern above): `uname -sm; df -h ~; node -v; pi --version; command -v npm git gh pi-projects pi claude agy opencode codex; git config --global user.email; date -u +%s`.
   - Compare the date with a local `date -u +%s`. If they are more than 60 s apart, turns are refused, so the operator enables NTP.
6. **Storage:** in a container, only a mounted volume survives a restart (check `df -h` and `mount`; the root overlay does not).
   - The repo and the mirror home (`home` in step 12) must be on that volume.
   - Worktrees go beside the repo.
7. **node:** 24.2+ is expected (22.23 also worked).
   - If it is missing, propose an install for the OS (macOS `brew install node`; on Linux, the operator's choice).
   - Put it on PATH in the login profile, then probe `node -v` again.
8. **pi-projects:** use the same version as here (`npm ls -g --depth=0 @gscode1/pi-projects`).
   - On the host: `npm install -g @gscode1/pi-projects@<version>`.
   - If it is empty here, the operator runs pi-projects from a checkout. Run `npm pack` there and `rex -S <label> cp <file>.tgz :`, then on the host `npm install -g ./<file>.tgz`.
   - If npm's global prefix is not writable, ask the operator: sudo, or a user prefix on the login PATH.
   - Check: `command -v pi-projects`.
9. **Agents:** install the missing ones (install only, no logins).
   - pi must be 1.8.0: `npm install -g @earendil-works/pi-coding-agent@1.8.0`. An older pi has no `--session-id`, and every turn fails with "Unknown option".
   - opencode must be 2.4 or newer (needs `opencode run --standalone`). 1.19.6 has no `--standalone`, and every turn fails with its usage text; 2.4.4 works.
   - Check: `pi --version`, and `opencode --version` when opencode is wanted.
10. **Hand-off (manual):** give the operator the exact steps to do on the host themselves (a Rex window on it, or ssh), then wait:
    - log in each agent wanted there (`claude`, then `/login`; `pi`, then `/login` or a provider key; agy through its own login; `opencode auth login`; `codex login`, or `codex login --device-auth` on a host without a browser);
    - `gh auth login`, then `gh auth setup-git`, so that `git push` uses it;
    - `git config --global user.name "<name>"` and `git config --global user.email "<email>"`. Threads commit, and without these every commit fails.

    Then verify each with the pattern:
    - `gh auth status`;
    - `git config --global user.email`;
    - one tiny real call per agent: `cd /tmp && claude -p "Reply OK"` and `cd /tmp && pi -p "Reply OK"`.

    Only a real reply counts. On one host, `claude auth status` said "logged in" while a proxy refused every call.
11. **Clone:** `git clone <url> <path>` on the host. Do this after `gh auth`: private repos need it. Check: `git -C <path> remote -v` and `git -C <path> fetch -q`.
12. **pp.json:** show the operator the diff, then add `"hosts": { "<label>": { "repo": "<path>", "home": "<path on the persistent volume>" } }`.
    - `home` is optional (default `~/.pp-remote/<repo name>`), and `~` is fine.
    - pp.json is tracked, so the operator commits it.
    - Once pp.json changes, the running coordinator's pp tools refuse and polling pauses until the operator runs `pi-projects trust`. Never run it yourself.
13. **Smoke test:** `pp_thread_new` with `host: "<label>"`, an agent that passed step 10 and the brief "Print hostname and `git remote -v`. Change nothing. Done means: both printed." Check that the report shows the host, then `pp_thread_close`.
14. **Memory:** add one line to MEMORY.md: the host label, its agents, the repo path, and anything unusual (container, proxy). No secrets.
