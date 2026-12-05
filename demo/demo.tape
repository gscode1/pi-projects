# README demo: one coordinator chat, two workers (claude and pi) in their own worktrees.
# Setup: /tmp/ppdemo/pi-projects is a fresh clone with `pi-projects init` run and a short
# .pp/AGENTS.md; /tmp/ppdemo/bin/pi-projects wraps this build's dist/cli.js.
# Reset between takes with demo/reset.sh (closes demo PRs and deletes their branches).
# Render: vhs demo/demo.tape   (the Output path can be overridden: vhs -o take1.gif demo/demo.tape)
Output "/tmp/ppdemo/out/demo.gif"
Output "/tmp/ppdemo/out/demo.txt"

Set Shell "bash"
Set Width 1200
Set Height 700
Set FontSize 16
Set Padding 12
Set Framerate 25
Set TypingSpeed 12ms
Set Theme "Catppuccin Mocha"
Set WaitTimeout 40m

Hide
Type "export PATH=/tmp/ppdemo/bin:$PATH PS1='$ ' && cd /tmp/ppdemo/pi-projects && clear" Enter
Show

Type "pi-projects chat" Enter
Wait+Screen@60s /ppdemo/
Sleep 1500ms

# Two small goals in one message.
Type "Two small goals, one PR each. 1) Claude: add a --version flag to the pi-projects CLI (prints the package.json version). Done means: PR open, a test covers it, npm run check green. 2) pi: add a short Troubleshooting section to the README for the 'a coordinator already runs' error. Done means: PR open, README only, npm run check green." Sleep 600ms Enter

Wait+Screen@120s /claude · running/
Wait+Screen@120s /· pi · running/
Sleep 3s

# The chat stays free while the workers run.
Type "what's on the list?" Sleep 500ms Enter
Sleep 9s

# Long wait: workers run, reports arrive by themselves.
Hide
Wait+Screen@40m /claude · (idle|waiting)/
Wait+Screen@40m /· pi · (idle|waiting)/
Show
Sleep 30s
