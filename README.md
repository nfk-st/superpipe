# superpipe

superpipe turns a short description of a change into a tested pull request, using AI coding agents. One agent writes a spec, another writes failing tests, another writes the code, and others review it. superpipe runs your tests itself, and stops for your approval before the code is written and again before anything is pushed.

Use it for a feature or fix that deserves a spec and a review, in a repo that has automated tests. For a one-line change, ask your coding agent directly.

It runs on macOS only. So far, only its maintainer has used it.

## Prerequisites

| You need | Check it with | You should see |
|---|---|---|
| macOS | `sw_vers -productVersion` | a version number |
| Node 22.18 or later | `node --version` | `v22.18.0` or higher |
| git, with your name and email set | `git config user.name && git config user.email` | your name, then your email |
| Paradev, open | `paradev status` | a line that includes `running (pid` |
| Claude Code, signed in | `claude auth status --text` | a line that starts `Login method:` |

Running it on your own repo also takes a GitHub account and one more tool. [That task](#run-superpipe-on-your-own-repo) sets them up when you get there.

If something is missing, install it. The `brew` commands on this page need [Homebrew](https://brew.sh).

- **Node or git:** run `brew install node git`.
- **git name and email:** run `git config --global user.name "YOUR NAME"` and `git config --global user.email "YOUR EMAIL"`. Both go on every commit you make.
- **Paradev:** this is the desktop app superpipe runs its agents in. [Download it](https://docs.paradev.com/install) and open it. Then put its `paradev` command on your PATH, and open a new terminal:

  ```bash
  echo 'export PATH="$HOME/.paradev/bin:$PATH"' >> ~/.zprofile
  ```

- **Claude Code:** run `curl -fsSL https://claude.ai/install.sh | bash`. Open a new terminal, run `claude` and sign in. It needs [a paid Claude plan or an Anthropic Console account](https://code.claude.com/docs/en/setup).

One setting has no command to check it. In Paradev, open **Settings → Behavior** and turn off chat, which opens agents in a chat window. superpipe can only drive agents that run in a terminal.

## Quick start

You'll have superpipe add a feature to a small practice project. It takes about five minutes and needs no GitHub account. It runs three short agent sessions on your Claude plan.

Words in CAPITALS, such as `RUN_ID`, are placeholders. Replace each one with your own value.

### 1. Install superpipe

Run this in the folder where you keep your code:

```bash
git clone https://github.com/nfk-st/superpipe.git
cd superpipe
npm ci
npm link
superpipe help
```

`npm link` puts the `superpipe` command on your PATH. The last line prints the list of commands, which starts like this:

```
superpipe                your runs, as an inbox (no arguments, in a terminal)
superpipe start  --slug <name> --brief <file.md> [--repo <path>] [--branch <name>]
superpipe resume <run-id> [--approve] [--note "..."] [--goto <stage>]
```

### 2. Create the practice project

Still in the `superpipe` folder:

```bash
bash demo.sh
node ~/superpipe-demo/greeter/greet.js Ada --shout
```

```
Made the demo project in /Users/you/superpipe-demo
Hello, Ada!
```

The project, `greeter`, prints a greeting. It ignores `--shout` for now. That's the feature superpipe will add.

### 3. Let Claude Code work in it

> **Security warning:** superpipe's agents run with Claude Code's permission prompts off. They can run any command on your Mac without asking you. Only use superpipe on code you trust.

```bash
cd ~/superpipe-demo/greeter
claude --dangerously-skip-permissions
```

Claude Code asks up to two questions. Both start with **No, exit** selected, so press the down arrow before Enter:

1. **Trust this folder?** Choose **Yes, I trust this folder**.
2. **WARNING: Claude Code running in Bypass Permissions mode.** Choose **Yes, I accept**. You won't see this one if you've accepted it before.

Then type `/exit` and press Enter.

Trust covers this folder only. Accepting the warning covers every folder, until you remove `skipDangerousModePermissionPrompt` from `~/.claude/settings.json`.

### 4. Start a run

A **run** takes one change from a description to finished code. The description is a text file called the **brief**, and the demo came with one. The **slug** is a short name you give the run.

In the same terminal:

```bash
export PIPELINE_HOME=~/superpipe-demo/home
superpipe start --slug shout --brief ~/superpipe-demo/brief.md --repo ~/superpipe-demo/greeter
```

The first line tells superpipe to keep its settings and runs in the demo's folder, apart from your own. It lasts until you close this terminal, so stay in it until the end of the quick start.

After about 20 seconds, the run stops and waits for you:

```
Added /Users/you/superpipe-demo/greeter to Paradev as project greeter (00000000-0000-0000-0000-000000000000).
Run shout-202612261331
Profile /Users/you/superpipe-demo/home/repos/greeter.json
Workspace 11111111-1111-1111-1111-111111111111
Worktree /Users/you/.paradev/worktrees/greeter/shout

13:31:04 [shout:spec] running spec (attempt 1/3)
13:31:05 [shout:spec] launched author claude:sonnet
13:31:21 [shout:spec] author verdict: advance
13:31:21 [shout:approve-spec] PAUSED (approval): approve-spec: approve to go on to tests. spec summary: Wrote docs/specs/shout.md …

Resume with: superpipe resume shout-202612261331 [--approve] [--note "..."] [--goto <stage>]
```

Your times, IDs and summary will differ. Reading it from the top:

- **`Run`** is the run's ID, which you'll need in a moment.
- **`Profile`** is the file that tells superpipe how to test this project.
- **`Workspace`** is the separate copy of the project that Paradev made for this run, and **`Worktree`** is the folder it's in.
- **`[shout:spec]`** is the run's slug, then its current **stage**. A stage is one part of a run, either done by its own agent or, like `approve-spec`, waiting for you.
- **`author`** is the agent doing the stage's work. **`verdict: advance`** means it finished, and the run can go on.

### 5. Read the spec and approve it

```bash
git -C ~/superpipe-demo/greeter show shout:docs/specs/shout.md
```

This prints the spec the agent wrote: what `--shout` should do, as a list of testable statements.

Now approve it. `RUN_ID` is the value after `Run` in the output above, such as `shout-202612261331`.

```bash
superpipe resume RUN_ID --approve
```

After about 30 seconds, the run finishes:

```
13:31:51 [shout:tests] running tests (attempt 1/3)
13:31:51 [shout:tests] launched author claude:sonnet
13:32:07 [shout:tests] author verdict: advance
13:32:07 [shout:implement] running implement (attempt 1/3)
13:32:08 [shout:implement] launched author claude:sonnet
13:32:21 [shout:implement] author verdict: advance
13:32:21 [shout:implement] gate: node --test
13:32:21 [shout:implement] DONE
```

The `gate` line is superpipe running the project's tests itself. `DONE` means they passed.

### 6. See it work

The finished code is on a branch called `shout`. Merge it and try it:

```bash
cd ~/superpipe-demo/greeter
git merge --quiet shout
node greet.js Ada --shout
```

```
HELLO, ADA!
```

### Remove the demo

When you've finished with it:

> **Data loss warning:** these commands permanently delete the practice project, and everything superpipe saved while `PIPELINE_HOME` was set. If you've already used superpipe on your own repo, run `ls ~/superpipe-demo/home/repos` first. If it lists anything besides `greeter.json`, that's your own profile: move it to `~/.superpipe/repos/`, and finish its runs before you go on.

```bash
cd ~
paradev workspaces delete WORKSPACE_ID --local
rm -rf ~/superpipe-demo
unset PIPELINE_HOME
```

`WORKSPACE_ID` is the value after `Workspace` in the output of `superpipe start`. `superpipe status RUN_ID` shows it too. `--local` means workspaces on this Mac.

Paradev still lists an empty `greeter` project, which you can remove in the app.

## Core concepts

- **Run:** one change, taken from your brief to finished code. Each run works on its own branch, in its own workspace, so your own copy of the repo stays free.
- **Stage:** one part of a run, such as `spec`, `tests` or `implement`. An agent called the **author** does the work, and in some stages others, called **reviewers**, check it. superpipe runs your tests itself after the code is written, rather than taking the agent's word for it.
- **Pause:** a point where the run stops and waits for you. If it wants your approval, `superpipe resume RUN_ID --approve` agrees to what it asks. If it hit a problem, `superpipe resume RUN_ID` does, once you've fixed it.
- **Profile:** a file on your Mac that tells superpipe how to set up and test one repo. The demo came with one. Your own repo needs one before its first run.

## Common tasks

Do the quick start first, because it installs superpipe and gets Claude Code ready. Then run `unset PIPELINE_HOME`, or open a new terminal, to go back to your own settings.

`YOUR_REPO` is the path to your own clone of a repo, such as `~/code/widget`. You can run these commands from any folder.

### Check your inbox

Run `superpipe` with no arguments and it opens your inbox: each of your runs as one thread, with the ones waiting on you at the top.

```
Needs you
  csv-export   widget    spec ready for your approval      2h
In flight
  seat-map     widget    writing the tests                 40m
Done
  greeting     greeter   finished                          3d
```

**Needs you** holds the runs that are paused, that have an agent waiting in its terminal, or whose `superpipe` command stopped. **In flight** holds the ones working. **Done** holds the runs of the last seven days. The age on each row is since the run last did anything.

Press **Enter** to open a thread and read what it needs from you.

> **Security warning:** approving code that's ready covers more than the first push. Until the pull request is merged or closed, superpipe can push more commits to its branch, force-push it, and reply to comments from your GitHub account, all without asking you again. The inbox asks you to confirm before approving code.

From an open thread:

| Key | What it does |
|---|---|
| `a` | Approves what the run asks for: the spec, the code, or its plan to send the work back a stage. |
| `r` | Replies. Your editor opens; save and quit to send the reply. Replying to code, to a run that wants to send its work back, or to a running run asks one thing first: plan, tests or code — the `spec`, `tests` and `implement` stages. Saving an empty file sends no note. |
| `f` | Shows the full spec, or the run's whole diff once the code exists. |
| `o` | Opens the run's workspace in Paradev, when an agent is waiting in its terminal. |
| `x` | Archives the thread: it leaves the inbox, and nothing is deleted. |
| `q` | Goes back, or quits. |

The keys run the same `superpipe resume` and `superpipe steer` commands that [Approve a run, or ask for changes](#approve-a-run-or-ask-for-changes) and [Redirect a run while it's working](#redirect-a-run-while-its-working) cover in detail; the inbox is the quick way to drive them.

A thread whose agent is waiting in its terminal has no reply — answer it in the terminal, with `o`, within four hours or the run pauses.

A reply starts the run again in the background, and the inbox closing or staying open changes nothing for it. If the run refuses what you asked, the reason shows in the inbox's last line.

### Run superpipe on your own repo

The repo needs to be on GitHub and have automated tests. Its main branch can't have commits you haven't pushed.

Expect about 40 minutes to the first approval and a few hours to the end. Those are medians from the maintainer's 18 runs, October to December 2026.

**1. Leave the demo's settings, and sign in to GitHub's command-line tool.** superpipe uses that tool, `gh`, to open the pull request.

```bash
unset PIPELINE_HOME
brew install gh
gh auth login
cd YOUR_REPO
gh repo view --json url --jq .url
```

The last line should print your repo's address, such as `https://github.com/acme/widget`.

**2. Create the repo's profile.**

```bash
superpipe profile --repo YOUR_REPO
```

Claude Code opens in the repo. Choose **Yes, I trust this folder** if it asks. It works out how to install and test the project, and asks you to confirm anything it isn't sure of. Let it save the file when it asks, then type `/exit`.

superpipe then tries the profile in a fresh copy of the repo. It prints a line that starts `Not covered:`, which is normal. You want the last line to be:

```
Profile check passed.
```

If the check fails, run the same command again. Claude Code picks up from the failure.

**3. Write the brief.** Replace the two lines in the middle with your own change:

```bash
mkdir -p ~/briefs
cat > ~/briefs/csv-export.md <<'EOF'
Add a "Download CSV" button to the saved reports page.
The file has one row per report, and the same columns as the table.
EOF
```

**4. Start the run.**

> **Cost warning:** a full run launches at least nine agents on your Claude plan. Four of them run at `max`, the highest effort setting, where Claude thinks for longer and uses more of your plan. Three use Claude's Fable model, which [some plans bill as extra usage](https://code.claude.com/docs/en/model-config). To avoid Fable, first [choose which models do the work](#choose-which-models-do-the-work).

```bash
superpipe start --slug csv-export --brief ~/briefs/csv-export.md --repo YOUR_REPO
```

Choose your own `--slug`, in lowercase letters, digits and dashes. It's also the name of the branch.

**5. Answer the first agent's questions.** The first stage, `grill`, interviews you about the brief. A notification tells you when it's ready. Open its terminal in Paradev and answer within four hours, or the run pauses. When you've agreed, it writes a fuller brief for the later stages.

**6. Approve twice.** The run pauses at `approve-spec`, once the spec is written, and at `approve-ship`, once the code is reviewed. Nothing is pushed before the second one. [Approve a run, or ask for changes](#approve-a-run-or-ask-for-changes) has the commands. If it goes the wrong way in between, [redirect it](#redirect-a-run-while-its-working).

> **Security warning:** the second approval covers more than the first push. Until the pull request is merged or closed, superpipe can push more commits to its branch, force-push it when your main branch moves, and reply to comments from your GitHub account, all without asking you again.

**7. Merge the pull request.** After the second approval, superpipe opens a draft pull request and prints its address:

```
14:20:07 [csv-export:ship] PR: https://github.com/acme/widget/pull/42
```

Leave the command running. It watches the pull request until it's merged or closed, for up to seven days. Meanwhile it has an agent fix failing CI and deal with review comments. You can stop it with Ctrl-C, and `superpipe resume RUN_ID` picks it up again.

When you're happy with the pull request, mark it **Ready for review** on GitHub and merge it as you normally would. The run then prints `DONE`.

**8. Put the workspace away.** After the merge:

```bash
superpipe status RUN_ID
paradev workspaces archive WORKSPACE_ID --local
```

`WORKSPACE_ID` is on the `workspace` line that `superpipe status` prints.

Paradev hides an archived workspace, then deletes its folder after a day by default. The branch stays in your clone.

### See what a run is doing

For every run at once, open the inbox instead: run `superpipe` with no arguments. What follows is one run in detail.

List your runs, most recently active last, to find the `RUN_ID`:

```bash
ls -tr ~/.superpipe/runs
```

Then ask for its status:

```bash
superpipe status RUN_ID
```

```
csv-export-202612270905: paused at approve-spec (attempt 1, 2 stage runs since the run started or was last resumed)
worktree /Users/you/.paradev/worktrees/widget/csv-export  branch csv-export
workspace 22222222-2222-2222-2222-222222222222

Stages (✓ done, ▶ running, ⏸ paused, · to come, – skipped):
  ✓ grill
  ✓ spec
  ⏸ approve-spec
  · tests
  · implement
  · review
  · approve-ship
  · ship
  · steward
```

An attempt is one try at a stage. A stage gets three, then the run pauses. The `steward` stage is the one that watches the pull request. Below the list, it prints why the run paused and its recent history.

To read each agent's verdict, which is what it decided and why:

```bash
superpipe log RUN_ID --verdicts
```

### Approve a run, or ask for changes

The inbox's `a` and `r` keys drive this; what follows is the command behind them. First look at the work. This shows everything the run has added so far:

```bash
git -C YOUR_REPO diff origin/main...BRANCH
```

`BRANCH` is the run's slug. If your repo's main branch has another name, use that instead of `main`. To browse the files, open the folder on the `worktree` line of `superpipe status RUN_ID`.

To approve it and go on:

```bash
superpipe resume RUN_ID --approve
```

If the pause says a stage `wants to send the run back to spec`, an agent has found a problem with the plan. Approving sends the run back to fix it.

To approve it and tell the remaining agents something:

```bash
superpipe resume RUN_ID --approve --note "Use the existing CsvWriter class."
```

To ask for changes, send the run back to the stage that got it wrong, and say what to change:

```bash
superpipe resume RUN_ID --goto spec --note "Leave out archived reports."
```

Use `spec` if the plan is wrong, `tests` if the tests check the wrong thing, and `implement` if the code doesn't follow the plan. The agent revises what's there rather than starting over, and the run stops for your approval again.

### Redirect a run while it's working

If you see a run going the wrong way, you don't have to wait for it to pause. Open a second terminal and send it back to the stage that got it wrong:

```bash
superpipe steer RUN_ID --to spec --note "Leave out archived reports."
```

```
Stopped the driver (pid 48213).
10:42:17 [csv-export:implement] settled the author turn the last driver left open
10:42:17 [csv-export:spec] running spec (attempt 1/3)
```

The "driver" is the `superpipe` command in your first terminal. It stops there, and the run carries on in this one. The work so far is kept, and every later agent sees your note.

Choose the stage the same way as when you [ask for changes](#approve-a-run-or-ask-for-changes). If the run is already paused, use `superpipe resume RUN_ID --goto` instead.

### Restart a run that stopped

A run also pauses when it hits a problem, such as an agent that needs a decision or a Claude usage limit. Find out why:

```bash
superpipe status RUN_ID
```

Look for the line that starts `Paused (escalation):`. An escalation is a pause because of a problem. If the problem is in the code, fix it in the folder on the `worktree` line. You don't need to commit it. Then:

```bash
superpipe resume RUN_ID
```

If an agent asked a question, answer it with a note:

```bash
superpipe resume RUN_ID --note "Negative totals are an error."
```

If status says `no driver is running it`, the `superpipe` command was stopped partway. The same `superpipe resume RUN_ID` continues it, with the work kept.

To give up on a run instead, press Ctrl-C if it's still going. Then [archive its workspace](#run-superpipe-on-your-own-repo), as in step 8 of that task, which also stops its agent. Its branch stays, so use a different slug next time.

### Choose which models do the work

You can set the model and effort of each stage's author and reviewers. This example uses less of your Claude plan. It replaces Fable everywhere, lowers `max` effort to `high`, and has one final reviewer instead of two.

> **Data loss warning:** this replaces `~/.superpipe/config.json`. If you already have one, edit it by hand instead.

```bash
mkdir -p ~/.superpipe
cat > ~/.superpipe/config.json <<'EOF'
{
  "stages": {
    "spec": {
      "author": { "agent": "claude", "model": "opus", "effort": "high" },
      "reviewers": [{ "agent": "claude", "model": "sonnet", "effort": "high" }]
    },
    "tests": {
      "reviewers": [{ "agent": "claude", "model": "sonnet", "effort": "high" }]
    },
    "review": {
      "reviewers": [{ "agent": "claude", "model": "opus", "effort": "high" }]
    }
  }
}
EOF
```

Check it against a repo that has a profile:

```bash
superpipe config --repo YOUR_REPO | grep '"model"'
```

You should see nine lines, each with `opus` or `sonnet`. The change applies to runs you start from now on.

To use other agents, such as Codex, see [Agents, models and effort](docs/reference.md#agents-models-and-effort).

## Troubleshooting

### `zsh: command not found: superpipe`

Run `npm link` again in the `superpipe` folder. If you use nvm or fnm, do this after switching Node versions, because each version keeps its own commands.

### `npm error code EACCES`

`npm link` can't write to the folder your Node uses for commands. Give it one in your home folder, then run `npm link` again in the `superpipe` folder:

```bash
npm config set prefix ~/.npm-global
echo 'export PATH="$HOME/.npm-global/bin:$PATH"' >> ~/.zprofile
```

Open a new terminal afterwards.

### `No profile in …` or `No run called …`, during the quick start

You're in a new terminal, so superpipe is looking in your own settings instead of the demo's. Run `export PIPELINE_HOME=~/superpipe-demo/home` and try again.

Outside the quick start, follow what the message says.

### `Claude Code hasn't trusted …` or `You haven't accepted Claude Code's warning …`

Repeat [step 3 of the quick start](#3-let-claude-code-work-in-it) in the folder the message names, then try again.

### `Paradev opened claude as a chat, which superpipe can't supervise`

In Paradev, open **Settings → Behavior** and turn off chat. Then run `superpipe resume RUN_ID`.

### `The template opens a PR with gh, and gh repo view failed`

superpipe can't reach the repo through `gh`, GitHub's command-line tool. (The template is the list of stages a run goes through.) Run `gh auth login`, and sign in with an account that can see the repo. Then try again.

### `main has … commit(s) that aren't on origin/main`

A run has to start from the code its pull request will merge into. Push those commits, or move them to another branch, then start again.

### `The branch … already exists`

An earlier run used the same slug. Start again with a different `--slug`. Or, if that run isn't finished, continue it with `superpipe resume RUN_ID`.

### `Setup left files that aren't ignored`

Installing your project created files that git doesn't ignore. Add the files it names to your repo's `.gitignore`, then commit and push that. Then run `superpipe profile check --repo YOUR_REPO`.

## Where to go next

- [Reference](docs/reference.md): every option, how a run works, and why it's built this way.
- [Profiles](docs/reference.md#profiles): every setting a repo can have, and how to share a profile with a teammate.
- [The steward](docs/reference.md#the-steward): what happens while superpipe watches your pull request.
- [Stop using superpipe](docs/reference.md#stop-using-superpipe): how to remove it.

What this page says about Paradev, Claude Code and `gh` was checked on 26 December 2026.
