# README demo: one coordinator chat (deepseek-v4.1-flash, thinking high), two threads (claude and agy) in their own worktrees.
# Setup: ~/demo/pi-projects is a clone of origin/main with `pi-projects init` run; its .pp has demo/pp-AGENTS.md as
# AGENTS.md (terse replies, tiny demo briefs), .pi/settings.json picks openrouter/deepseek/deepseek-v4.1-flash-1017
# with defaultThinkingLevel high for the coordinator, and pp.json agentArgs pick fast thread models
# (claude: --model claude-sonnet-5-5 --effort low; agy: --model gemini-4-hydrogen-low). /tmp/ppdemo/bin/pi-projects
# execs the main checkout's dist/cli.js: run `npm run build` there first. The real path (not /tmp) keeps the footer at ~/demo/....
# demo/ci-green.sh (started in the hidden first line, run from the repo root) ends the take once both PRs pass CI.
# Reset between takes with demo/reset.sh (closes demo PRs and deletes their branches, moves the clone to origin/main).
# Every wait for a model is hidden, so the GIF only shows something happening.
# Render: vhs demo/demo.tape   (the Output path can be overridden: vhs -o take1.gif demo/demo.tape)
Output "/tmp/ppdemo/out/demo.gif"
Output "/tmp/ppdemo/out/demo.txt"

Set Shell "bash"
Set Width 1200
Set Height 700
Set FontSize 16
Set Padding 12
Set Framerate 25
Set TypingSpeed 6ms
Set Theme "Catppuccin Mocha"
Set WaitTimeout 20m

Hide
# ci-green.sh writes "ci green" to /tmp/ppdemo/ci.txt once both demo PRs pass CI (see the end).
Type "export PATH=/tmp/ppdemo/bin:$PATH PS1='$ ' && : > /tmp/ppdemo/ci.txt && (sh demo/ci-green.sh > /tmp/ppdemo/ci.txt &) && cd ~/demo/pi-projects && clear" Enter
Show

Type@40ms "pi-projects chat" Sleep 300ms Enter
Hide
Wait+Screen@60s /deepseek-v4.1-flash/
Sleep 1s
Show
Sleep 800ms

# Two tiny goals in one message.
Type "Two goals, one PR each. Claude: add a --version flag to the CLI, with a test. agy: add a Troubleshooting line to the README for the 'a coordinator already runs' error. Done means: PR open, npm run check green." Sleep 700ms Enter
Sleep 1s
Hide
Wait+Screen@120s /claude-sonnet-5-5 · running/
Wait+Screen@120s /hydrogen-low · running/
Sleep 6s
Show
Sleep 3s

# While the threads work, watch one live (/pp or Ctrl+Q; with two threads open, a selector picks one).
Hide
Sleep 15s
Show
# The second row is agy (started second); its turn runs longer than claude's, so the viewer shows live work.
Ctrl+Q
Sleep 1200ms
Down Sleep 600ms
Enter
Hide
Wait+Screen@30s /turn \d+ running/
Show
Sleep 4s
# Cut to the same viewer a little later, when it has grown to six tool rows or the turn is done.
Hide
Wait+Screen@5m /(→[\s\S]*){6}|turn \d+ done/
Show
Sleep 5s
Escape
Sleep 1200ms

# Threads finish and report by themselves.
Hide
Wait+Screen@20m /of \d met/
Sleep 5s
Show
Sleep 3500ms
Hide
Wait+Screen@20m /of \d met[\s\S]*of \d met/
Sleep 5s
Show
Sleep 3500ms

# The files they changed, tagged by thread; Enter opens one.
# Esc closes the argument menu: Enter there would only apply the completion.
Type@40ms "/pp view" Sleep 500ms Escape Sleep 200ms Enter
Hide
Wait+Screen@30s /\d+ changed/
Show
Sleep 3500ms
Down Sleep 1500ms
Enter
Sleep 4500ms
Escape
Sleep 1200ms

# CI on the PRs turns green. The dot colour is not on the screen as text, so while hidden the viewer shows
# ci-green.sh's output file until it says so; the PR dots poll every minute, hence the wait after Esc.
Hide
Type "/pp view /tmp/ppdemo/ci.txt" Sleep 500ms Escape Sleep 200ms Enter
Wait+Screen@40m /ci green/
Escape
Sleep 70s
Show
Sleep 9s
