# README demo: one coordinator chat (deepseek-v4.1-flash, thinking high), two threads (claude and agy) in their own worktrees.
# Setup: ~/demo/pi-projects is a clone of origin/main with `pi-projects init` run; its .pp has demo/pp-AGENTS.md as
# AGENTS.md (terse replies, tiny demo briefs), .pi/settings.json picks openrouter/deepseek/deepseek-v4.1-flash-1017
# with defaultThinkingLevel high for the coordinator, and pp.json agentArgs pick fast thread models
# (claude: --model claude-sonnet-5-5 --effort low; agy: --model gemini-4-hydrogen-low). /tmp/ppdemo/bin/pi-projects
# execs the main checkout's dist/cli.js: run `npm run build` there first. The real path (not /tmp) keeps the footer at ~/demo/....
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
Type "export PATH=/tmp/ppdemo/bin:$PATH PS1='$ ' && cd ~/demo/pi-projects && clear" Enter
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

# The chat stays free while the threads run.
Type "what's on the list?" Sleep 400ms Enter
Sleep 1s
Hide
Sleep 12s
Show
Sleep 3s

# While the threads work, look at the files they changed so far (tagged by thread).
Hide
Wait+Screen@20m /· running · 2 min/
Show
# Esc closes the argument menu: Enter there would only apply the completion.
Type@40ms "/pp view" Sleep 500ms Escape Sleep 200ms Enter
Hide
Wait+Screen@30s /\d+ changed/
Show
Sleep 5s
Down Sleep 700ms Down Sleep 700ms Down Sleep 2s
Escape
Sleep 1500ms

# Threads finish and report by themselves; CI on the PRs turns green (PR dots poll every minute).
Hide
Wait+Screen@20m /of \d met/
Sleep 5s
Show
Sleep 3500ms
Hide
Wait+Screen@20m /of \d met[\s\S]*of \d met/
Sleep 150s
Show
Sleep 9s
