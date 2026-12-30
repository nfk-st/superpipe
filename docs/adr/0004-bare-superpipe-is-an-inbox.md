---
status: accepted
---

# Bare superpipe is an inbox, and its replies drive runs in the background

Oversight used to be three commands and a folder listing: `ls ~/.superpipe/runs`, `superpipe status <id>`, and remembering which flag answers which kind of pause. Now bare `superpipe` in a terminal opens a mailbox of the runs: one row each — slug, repo, a plain-English status, an age — in three groups, the ones that need the operator first, and opening one says what to decide. `a` approves (asking first for code, since approving it pushes and comments as the operator until the PR closes), `r` replies through the operator's own editor, and every action spawns the existing `resume` or `steer` as a detached driver, so closing the inbox never stops a run. An agent waiting in its terminal is recorded in the run's state, so a wait shows up as needing the operator.

## Considered Options

- **A TUI framework, ink or similar.** Rejected: 26 direct dependencies plus React 19 for a single-column list, while the hard parts — handing the screen to the editor and the pager, and refreshing while background drivers change runs — stay hand-written either way. `src/mail.ts`, where every row and message is a pure function, survives a migration if a framework ever earns its place.
- **An inline single-line reply box.** Rejected: mid-line editing is the costliest widget in a hand-rolled TUI, and one line wide; the operator's own `$VISUAL`/`$EDITOR` already edits multi-line notes, and shares its screen hand-off with the pager.
- **Inbox actions of its own, beside `resume` and `steer`.** Rejected: the keys spawn the CLI's own commands as detached drivers, so every existing guard still applies and every refusal surfaces in the inbox's status line. A second action path would drift from the CLI's.

## Consequences

- Bare `superpipe` in a terminal no longer prints the commands: `superpipe help` does. Outside a terminal it still prints them.
- The inbox is the quick oversight surface and `status`/`log` the detailed one; the README links them and keeps one recommended way per task.
- The shell is hand-rolled, so terminal quirks are ours: the 5-second redraw may flicker (a delta render is the small fix), and bad or old run files must never crash it — the rule behind the lenient digest and the guarded rendering.
- shortcut: a polled agent waiting on the human is only caught when it writes its verdict or times out, so only agents with state hooks show as waiting.
- Each reply appends its driver's console output to `runs/<id>/driver.out`.
- Nothing automated covers real Paradev, real agents or a real editor: the first live run is the check.
