# superpipe reference

Everything superpipe does, in full. New here? Start with the [README](../README.md).

Walks a brief through a **template** of stages, with an agent, model and effort you choose for each one. The default template grills you about the idea, then runs spec, tests, implement, review and ship, and stewards the PR until it merges. A stage can send the run back to any earlier stage with an author.

Agents do the judgement work. The driver does everything that should be deterministic: which files each stage may touch, running tests, committing, loop caps, pauses for your approval, and pushing. Agents talk to it through one file each, a JSON verdict.

It's optional, per person and per repo. Nothing pipeline-related is committed to a repo, and stopping leaves nothing in a repo to tidy up (see "Stop using superpipe"). The vocabulary is in `CONTEXT.md`.

## Install

You need the README's [prerequisites](../README.md#prerequisites), with Paradev open during runs, and the GitHub CLI (`gh`), signed in. You also need any other agent your own lineup uses, such as Codex, and the `openspec` CLI for a repo on the openspec preset.

`start` checks these before it changes anything:
- **Each agent in your lineup** has to be in `paradev agents list --local`, and its program on your PATH. Paradev's own wrappers in `~/.paradev/bin` don't count, since they only look for the real program. A missing one would otherwise stall each attempt in a shell that says "command not found".
- **A template that opens or watches a PR** needs `gh repo view` to work in the repo: `gh` installed, signed in, and able to see it.

`resume` checks both again, since a run can wait long enough for either to change.

Then clone and link it, as in [step 1 of the quick start](../README.md#1-install-superpipe).

**Update with `git pull` between runs.** A run freezes its config and prompts at `start`, but the driver is whatever is checked out. `resume` warns when superpipe has moved since the run started.

## Before a repo's first run

- **Trust the repo once in each agent your lineup uses.** Run `claude`, and `codex` or `agy` if your lineup has them, in the repo's main checkout, and accept the trust prompt.
  - A worktree inherits its main checkout's trust. Paradev copies it over for Antigravity, from 2.0.12 on ([#10112](https://github.com/ParadevAI/Paradev/pull/10112)). For Codex and Antigravity, a trusted parent folder doesn't count.
  - The prompt appears before anything reports "needs input", so an untrusted repo's first stage would hang silently. `start` refuses such a repo. It also refuses when an agent in your lineup has no config file at all, because then it has never trusted any repo.
- **Accept Claude Code's bypass warning once.** Paradev launches it with permission prompts off, and the first time, it asks you to accept that. Run `claude --dangerously-skip-permissions` and accept. This is once per person, not per repo.
  - Like the trust prompt, it would hang the first stage silently, so `start`, `resume` and `steer` refuse until `~/.claude/settings.json` (or `settings.json` in `CLAUDE_CONFIG_DIR`) has `"skipDangerousModePermissionPrompt": true`. Claude Code writes that when you accept ([its settings reference](https://code.claude.com/docs/en/settings-reference#skipdangerousmodepermissionprompt), read 26 Dec 2026).
  - Managed settings can hold the key instead, which superpipe doesn't read. If Claude Code asks you nothing, add the key to your own settings.
- **Turn off chat in Paradev's Settings → Behavior.** With it on, Paradev 2.0.17 and later open Claude Code and Codex as chats, which superpipe can't supervise ([agent-surface.ts](https://github.com/ParadevAI/Paradev/blob/desktop-v2.0.23/packages/tools/src/lib/agent-surface.ts), read 24 Dec 2026). Paradev's onboarding picks chat unless you pick terminal. A run whose agent opens as a chat closes it and pauses, saying this.
- **The repo needs a profile.** `superpipe profile --repo <path>` has Claude Code write one with you, then checks it. Running it first also gets you Claude Code's trust prompt for the repo. See "Getting a profile".

`start` adds the repo to Paradev as a project if it isn't one. It also fetches the base branch. A local base that's only behind `origin/<base>` is fast-forwarded. One with commits of its own is refused, saying what to do, because a run must start from exactly the code its PR merges into.

## How a run works

One Paradev workspace (one worktree) per run. The template's stages run one after another inside it.

At `start`, the driver resolves the repo's config and freezes it and the prompts into the run's folder. It then runs the profile's `setup` in the new worktree. For each stage it:

1. **Writes the context.** It copies the frozen prompts into the worktree's `.pipeline/run/prompts/`, where git ignores everything under `.pipeline/`, and writes `.pipeline/run/context.md`: the brief, the stage, its writable paths, the spec format, your notes, the run's history, and anything the stage must address first.
2. **Launches the stage's author** with `paradev agents create`. The author reads the contract, the repo's instruction file (`AGENTS.md` or `CLAUDE.md`), the stage's prompt and the context, in that order.
3. **Watches it** until it writes a verdict: `advance`, `revert` with a target stage, or `blocked`. An agent that goes idle without one gets one nudge. When Paradev reports one waiting for input, you get a desktop notification, and its clock stops meanwhile.
4. **Settles the turn, whatever its outcome.** Files the stage may not write go back to how they were when the stage started, and everything else becomes the stage's one commit. An author that touched such files and meant to advance loses an attempt, and its retry is told which files.
5. **Runs the stage's own checks, then its gate.** A failure costs an attempt, and the work stays in place for the retry.
6. **Launches the stage's reviewers** in parallel, against that commit. Their edits are thrown away, commits included.
7. **Moves on:** to the next stage, back to an earlier one, round again, or into a pause for you.

**Nothing an author wrote within its paths is ever thrown away.** Not by a retry, a failed gate, a pause, a crash or a loop-back. Only reviewers' edits are reset, and a rebase the steward hasn't finished resolving (see "The steward").

**A revert keeps the tree.** It moves the run back to the target stage, and that stage's author revises what's there: later stages' work included. Each stage the run passes through again is told why the run came back, until the stage that sent it back advances again.

**Reviewers decide together.** If any reviewer reverts, the work goes back to the earliest target any of them named. A revert to the reviewers' own stage is a revision round: its author revises its own work. When reviewers named different stages, the reason says so and tells each stage to do only its own part.

**Each visit to a stage is one commit,** whatever built it: retries, revision rounds, the agent's own commits. A stage that changed nothing makes no commit.

- **The commit subject** is the author's conventional `subject`, such as `test: cover the CSV writer`. A missing or malformed one becomes `<commitType>: <summary>`, cut at a word boundary within 65 characters.
- **No git hooks run on the driver's commits.** See "Deliberate choices".

**Gates** are the driver's own test runs, never an agent's claim:

- **`red`:** the test command must fail once the author is done, so new tests prove the behaviour is missing. Once the branch has code (a committed change no stage up to this one may write), a passing suite stops being proof of anything, so the result goes to the stage's reviewers instead. `testsMustFailBeforeImplement: false` turns red gates off, for a pure refactor.
- **`green`:** the test command and the profile's checks must pass. A failing test command is re-run once before the driver acts on it, so one flaky test doesn't cost the stage. A command the driver killed for hanging isn't re-run, and nor are the checks.
- **On a review-only stage,** the green gate runs before the reviewers. If it fails, the run goes back to the nearest earlier author stage with a green gate.
- **Gate and setup commands are killed after 30 minutes,** with everything they started, and that isn't configurable. A killed command fails without a re-run, at a red gate too: a suite that never ends proves nothing.
- **What a gate's commands leave in the worktree is undone,** so it never reaches a commit. A command that passes but edits a tracked file, such as `lint --fix`, fails the gate, because it didn't judge the committed code.

Run state lives outside the worktree, in `~/.superpipe/runs/<id>/`: the state, the frozen config and prompts, `log.jsonl`, and every gate's output. So nothing the driver commits or resets touches it.

## The default template

`templates/default.json`:

| Stage | Author | Reviewers | Writes | Gate |
|---|---|---|---|---|
| grill | `claude` `opus` high, talking with you | none | nothing but the brief | none |
| spec | `claude` `fable` max | `claude` `opus` max | `paths.spec` | none |
| approve-spec | you | | | |
| tests | `claude` `opus` xhigh | `claude` `fable` high | `paths.tests` | red |
| implement | `claude` `sonnet` xhigh | none | everything but spec and tests | green |
| review | none | `claude` `fable` max, `claude` `opus` max | nothing | green |
| approve-ship | you | | | |
| ship | `claude` `sonnet` medium | none | `paths.changelog`, and the PR body | green, then push and open the PR |
| steward | `claude` `sonnet` high | none | everything but spec and tests | green |

- **grill** asks you about the brief, one question at a time, in its terminal. Its rewritten brief replaces the one you started with. Paradev notifies you when it's ready.
- **A revert to spec pauses for your approval** first (`approveRevert`).
- **ship's PR is a draft** unless the profile sets `ship.draftPr` to false. Its title is the first heading of the body ship writes.
- **steward** watches the PR until it merges or closes. See "The steward".

No reviewer in it runs the model of the author it reviews. `start` warns when your own lineup does.

## Your config

`~/.superpipe/config.json` is yours. It's merged over superpipe's `defaults.json`:

- **Objects merge key by key.** Arrays and an `author` replace the default outright.
- **`stages.<id>` merges into the template's stage of that id.** It can set any stage key but `id`. A stage the template lacks is refused.

Mixing vendors is recommended. For example, Codex reviewing the spec and writing the tests:

```json
{
  "stages": {
    "spec": { "reviewers": [{ "agent": "codex", "model": "gpt-6-sol", "effort": "max" }] },
    "tests": { "author": { "agent": "codex", "model": "gpt-6-sol", "effort": "max" } }
  }
}
```

Your config also owns:

- **`template`:** the template a run walks. Default `default`.
- **`limits`:** `maxAttemptsPerStage` (3), `maxReviewRounds` (4), `maxTransitions` (25), `humanWaitSec` (4 hours), `stallSec` (240), `defaultTimeoutSec` (3600), `watchSec` (60) and `watchDays` (7).
- **`stages.<id>.timeoutSec`:** an agent's working time. Time Paradev reports it waiting for you doesn't count, which needs the `agents wait` path (see "Supervision"). The default template gives implement 5400 and ship 1200.
- **`fatalPhrases`:** words that mark an agent's failure as a quota or login problem, beyond the built-in ones, so the run pauses instead of retrying. They're matched in the last 20 lines of its screen, ignoring case.
- **`profileAgent`:** the command `superpipe profile` starts. Default `claude`.

A profile can't set `template`, `limits`, `profileAgent`, or any stage key but the four in "Profiles".

A key superpipe doesn't know, such as a misspelt one, is refused in your config and in a profile. The exception is under `paths`, where a template of yours may use names of its own.

`superpipe config --repo <path>` prints the config a run in that repo would freeze.

### Your own template

Copy `templates/default.json` to `~/.superpipe/templates/<name>.json`, change it, and set `"template": "<name>"` in your config. Yours wins over a shipped one of the same name.

A template is `{ "stages": [...] }`, in the order a run walks them. Each stage takes:

| Key | Meaning |
|---|---|
| `id` | Lowercase letters, digits and dashes, unique in the template. Reverts, `--goto` and prompt files name it. |
| `human` | A pause for your approval. A human stage has no agents. |
| `author` | The agent that does the stage's work. Omit it for a review-only stage. |
| `reviewers` | Agents that judge the author's work in parallel. |
| `interactive` | The author talks with you in its terminal. When it stops to wait, the driver waits for you instead of nudging it. |
| `writes`, `forbids` | Globs the author may write, and globs carved out of them. `{paths.<name>}` stands for that profile path, and `{slug}` for the run's slug. |
| `gate` | `red` or `green`. See "How a run works". |
| `commitType` | The commit type when the author's subject is malformed. Default `chore`. |
| `approveRevert` | Pause for your approval before a revert to this stage. |
| `pr` | Push and open the PR once this stage advances. |
| `watch` | `"pr"`: watch the run's PR. Only the last stage can, and it needs an author. |
| `timeoutSec` | The agents' working time. |

A stage's agents need prompts: `<id>.md` for its author and `<id>.review.md` for its reviewers. Put new ones in `~/.superpipe/prompts/`, where a file also overrides the shipped prompt of the same name. `start` refuses a template whose agents have no prompt, before any workspace exists.

## Agents, models and effort

- **`claude`:** Paradev's stock preset. It takes the models and efforts Paradev's model picker offers for Claude Code, or a pinned id. The default template uses `fable`, `opus` and `sonnet`.
- **`codex`:** the stock preset. `codex debug models` lists its models and the efforts each one takes. `start` refuses a Codex model or effort that list doesn't have, before any workspace exists. If Codex can't list them, such as when it's logged out, `start` only warns.
- **`agy`:** Antigravity, Google's agent CLI, which runs Gemini models such as `gemini-4-neon`. Use Paradev 2.0.23 or later: 2.0.12 brought the trust above, and 2.0.11's model list didn't have `gemini-4-neon`. `agy models` lists its models, a line per effort. `start` refuses an agy model or effort that list doesn't have. It also refuses when agy can't list them, since a logged-out agy can't run a stage. Nothing has run agy through superpipe yet (24 Dec 2026).
- **A custom Paradev agent row,** named by its UUID, with an optional `label` for logs. Paradev's CLI couldn't create one as of 2.0.11, so make it in the app.

For other agents, superpipe hands the model and effort to Paradev unchecked. Paradev 2.0.11 refused one outside its own list before launch, which surfaces as a retry reason. 2.0.23 passes them as written, for the agent to accept or reject ([agent-models.ts](https://github.com/ParadevAI/Paradev/blob/desktop-v2.0.23/packages/shared/src/agent-models.ts), read 24 Dec 2026).

### GLM through Claude Code

GLM runs inside Claude Code, through Z.ai's Anthropic-compatible endpoint, on a custom row.

- **Its command:** `exec env ANTHROPIC_MODEL=glm-5.4[1m] ANTHROPIC_BASE_URL=https://api.z.ai/api/anthropic ANTHROPIC_AUTH_TOKEN=<your Z.ai key> API_TIMEOUT_MS=3000000 claude --dangerously-skip-permissions`
  - The model is the newest on Z.ai's [latest-model page](https://docs.z.ai/devpack/latest-model.md) on 24 Dec 2026. The run in "What has run for real" used `glm-5.3-flash[1m]`.
  - The endpoint and variables are from Z.ai's [Claude Code page](https://docs.z.ai/devpack/tool/claude.md), which has the current ones.
  - `[1m]` declares a 1M-token window to Claude Code, which strips it before calling Z.ai ([Claude Code's model config](https://code.claude.com/docs/en/model-config)).
- **The other fields:** prompt transport `argv`, no prompt-only args, resume args `--resume`, fork args `--resume {sessionId} --fork-session`.
- **Paste the key's literal value.** When Paradev types the command into zsh, it single-quotes any argument holding a character like `$` or `[` ([agent-prompt-launch.ts](https://github.com/ParadevAI/Paradev/blob/030cc7a1449c01952ced91cc685036e1a4fbfd4c/packages/shared/src/agent-prompt-launch.ts), read 24 Dec 2026). So `$GLM_API_KEY` would never expand, and the same quoting keeps `[1m]` from being read as a glob.
- **The `exec`** ends the terminal when Claude Code exits.
- **Because it's Claude Code,** Paradev's global Claude hooks report its state, so the driver supervises it with `agents wait`. It also needs the repo trusted in Claude Code.
- **Unverified:** what Claude Code's effort becomes at Z.ai. Z.ai's effort table, on its Claude Code page, covers `reasoning_effort`, not the `output_config.effort` Claude Code sends.

## Profiles

A **profile** holds a repo's facts and conventions: how to set it up and test it, which paths each stage owns, and how its PRs look.

- **Your profiles** live in `~/.superpipe/repos/`, one per repo. Profiles are personal, shared by export and import (`docs/adr/0002-profiles-are-personal.md`).
- **A profile matches the repo's `origin` by its `remote`.** `git@github.com:org/repo.git`, `ssh://git@github.com/org/repo` and `https://github.com/org/repo` all match, whatever the case. An ssh host alias such as `git@github-work:` doesn't. `start` prints the profile it used.

```json
{
  "remote": "git@github.com:acme/widget.git",
  "preset": "openspec",
  "setup": "npm ci",
  "commands": { "test": "npm test", "checks": ["npm run typecheck"] },
  "paths": { "tests": ["src/**/*.test.ts"] },
  "ship": { "draftPr": false }
}
```

- **`preset`:** the spec format, `markdown` (the default) or `openspec`. See "Spec formats".
- **`setup`:** run by the driver in each new worktree before the first stage. Anything it writes must be gitignored. If it fails, or leaves files that aren't ignored, the run pauses and `resume` runs it again.
- **`setupReadyFile`:** for a repo whose own Paradev setup script runs in the background. End the script by touching a file, such as `node_modules/.setup-done`, and name that file here. The driver waits up to `setupTimeoutSec` (900) for it before the first stage.
- **`commands.test` and `commands.checks`:** what the gates run. Exit 0 is a pass. `{base}` stands for the commit the run forked from, so a monorepo can test only what changed, as in `nx affected --base={base}`.
- **`paths.tests`:** what the tests stage owns. Implement and steward can't touch anything that matches, so keep it as narrow as the repo's real test layout.
- **`paths.spec` and `paths.specDoc`:** markdown only, for example `docs/specs/{slug}.md` for both. The openspec preset supplies them.
- **`paths.changelog`:** what ship may write.
- **`stages.<id>`:** only `checks`, extra commands run after the author and before the gate, and `extraWritable`, `extraForbidden` and `forbiddenExcept`, which widen or narrow the stage's paths.
- **`instructions`:** the repo's instruction file, if it's neither `AGENTS.md` nor `CLAUDE.md`. Without it, the driver points every agent at `AGENTS.md`, or else `CLAUDE.md`, which matters for Codex: it reads only `AGENTS.md` by itself.
- **`ship.prBody`:** `"none"` for a repo whose PRs carry a title only, because a bot writes the summary. The PR is then opened with `--body ""`, and titled with the branch's first `feat`, `fix`, `refactor` or `perf` commit subject. The default, `"pr.md"`, uses the body the ship author writes.
- **`ship.draftPr`, `ship.push` and `ship.baseBranch`:** default `true`, `true`, and origin's default branch. With `ship.push` false there's no PR to watch, so the run has no steward and is done after ship.
- **`testsMustFailBeforeImplement`:** `false` turns red gates off.

**Repo knowledge every agent needs belongs in the repo's committed `AGENTS.md`,** not in a profile. That way it reaches people and agents outside the pipeline too.

**A run freezes its resolved config and prompts at `start`,** so editing a profile, your config, a template or a prompt doesn't change a run under way. The exception is a run whose setup hasn't succeeded yet: `resume` re-reads them then. To change a live run's prompts, edit `~/.superpipe/runs/<id>/prompts/`.

### Getting a profile

```bash
superpipe profile --repo ~/code/widget                       # Claude Code writes or revises it with you, then it's checked
superpipe profile check --repo ~/code/widget                 # setup, test and checks in a throwaway worktree
superpipe profile export --repo ~/code/widget > widget.json  # to hand to a teammate
superpipe profile import widget.json
```

- **Build** opens Claude Code in the repo, with a prompt (`prompts/profile.md`) naming the file to write and any profile or failed check to start from.
  - Claude asks you whatever the repo doesn't settle, such as which projects a monorepo's tests should cover.
  - It asks permission once, to write the file outside the repo.
  - When you `/exit`, superpipe checks what it wrote.
- **Check** runs in a fresh worktree at origin's base branch, as a run would. So gitignored build output in your checkout can't hide a step that setup is missing.
  - It stops at the first failure, and keeps that command's output in `~/.superpipe/checks/`.
  - It doesn't cover the re-run of a failing test command, `stages.<id>.checks`, `setupReadyFile`, or the repo's own Paradev setup script.
- **Import** refuses a profile that sets what an operator owns, or a key superpipe doesn't know. It saves over the profile you already have for that repo, so no stale copy can outrank it.

## Spec formats

- **`markdown`**: one spec document. Its acceptance criteria are numbered `AC-1`, `AC-2`, and so on.
- **`openspec`**: the spec is an OpenSpec change at `openspec/changes/<slug>/`, with a proposal, delta specs, and a design if one is needed.
  - After the spec author, the driver checks that `proposal.md` isn't empty and runs `openspec validate <slug> --type change --strict`. A failure costs an attempt, with the validate output as the reason.
  - Implement writes and ticks `tasks.md`, which the driver checks exists. It can't touch `openspec/specs/` or any other change.
  - The pipeline never archives. Living specs update when you archive the change, after it merges.
  - `start` checks the slug against OpenSpec's naming rules. It refuses a slug that already names a living spec on the base branch, and it needs `openspec` on the PATH.
  - A change already on the base branch, such as a proposal merged ahead of its code, is the spec stage's starting draft. `start` says so.
  - The preset's checks are keyed by the stage ids `spec` and `implement`, so a template that renames them loses those checks.

## Usage

```bash
superpipe start --slug csv-export --brief ~/briefs/csv-export.md --repo ~/code/widget --branch feat/widget-csv-export
superpipe status csv-export-202610230505
superpipe log csv-export-202610230505 --verdicts    # every agent verdict, with its full reason; drop --verdicts for the whole log
superpipe resume csv-export-202610230505 --approve
superpipe resume <id> --approve --note "use the existing CsvWriter"
superpipe resume <id> --goto spec --note "AC-4 is wrong: totals exclude tax"
superpipe steer <id> --to implement --note "the saved-reports row has no CSV button"
```

`--repo` is the current folder unless you name one. A folder inside the repo, or a linked worktree of it, stands for the repo's main checkout.

The run's branch is the slug unless `--branch` names one in the repo's own convention, such as `feature/WID-142-csv-export`. The driver pushes and opens the PR from it, so pick it at `start`: renaming a pushed branch on GitHub closes its open PR. `start` refuses one that's only a number, which `gh` would take for a PR, and the base branch itself. It also refuses `feature` if origin has `feature/x`, and the other way round, since git can't keep both.

**`start` also refuses a branch that already exists, here or on origin.** The run would build on its commits and put them in the PR, without showing them to the reviewers. Resume that branch's run, or start on another `--branch`. To start over on the same branch, delete its workspace, then the branch:

```bash
paradev workspaces delete <ws-id> --local      # loses uncommitted changes, and can't be undone
git -C <repo> branch -D <branch>               # loses commits that are nowhere else
git -C <repo> branch -dr origin/<branch>       # if it was pushed, once it's gone from origin
```

Archiving isn't enough: asked for a workspace on that branch, Paradev restores the archived one ([workspaces.ts](https://github.com/ParadevAI/Paradev/blob/cli-v2.0.23/packages/host-service/src/trpc/router/workspaces/workspaces.ts), read 26 Dec 2026).

**If the repo's commit subjects carry a scope, name it in the brief,** for example "Commit scope: `reports`". Otherwise each author guesses one from the code's history.

**`status`** shows where the run is, each stage marked done (✓), running (▶), paused (⏸), to come (·) or skipped (–), then the latest history.

**`--note`** persists. Every agent sees it for the rest of the run.

**`--goto <stage>`** sends a paused or stopped run to any stage, earlier or later, keeping the tree. At a pending revert, it also passes the reviewers' reason on. Going ahead past an approval stage needs `--approve` too, so a mistyped stage can't push work you haven't approved.

**`steer`** does the same to a run whose driver is still going. It stops that driver, as Ctrl-C would, then resumes the run at `--to`.

**Ctrl-C is safe.** `resume` closes leftover agent terminals and settles whatever was interrupted: an author's work is kept and the author told so, and reviewers' edits go.

**Edit the worktree while the run is paused, if you like.** Your changes become their own commit when you resume, and the stage carries on after them.

- **Stay on the run's branch.** `resume` is refused on any other, and tells you how to go back.
- **The exception is a stage cut off partway,** by a driver error or a stopped driver. `resume` can't tell your changes from the agent's there, so it undoes what the stage may not keep, yours included.
- **A rebase left stopped is aborted,** yours at a pause or an agent's when its turn ends. The branch goes back to where it was before that rebase.
- In both cases it keeps a copy of what it undoes, and logs where, as `refs/superpipe/<run-id>/<time>`. `git restore --source=<that ref> -- <file>` brings a file back, and `git update-ref -d <that ref>` deletes the copy.

`resume` refuses while another superpipe process is still driving the run. The driver's pid is in `driver.pid` in the run's folder until it exits. A pid left by a reboot or a `kill -9` is ignored, even if another program has it by now. If another run's driver has it, the error tells you to delete the file.

The run pauses, with a desktop notification, when:

- **It reaches a human stage, or a revert to a stage with `approveRevert`.** `resume --approve` goes on. `--goto` sends it elsewhere.
- **Setup fails,** leaves files that aren't ignored, or `setupReadyFile` doesn't appear within `setupTimeoutSec`.
- **A stage fails `maxAttemptsPerStage` times,** or goes `maxReviewRounds` rounds without its reviewers accepting it.
- **The run hits `maxTransitions`.** It counts stage runs since the run started or was last resumed, 25 by default. This catches ping-pong between stages. Steward visits count too, so a busy PR can reach it. Any resume starts a fresh count.
- **An agent returns `blocked`, or a reviewer fails to run.**
- **An agent fails for a reason a retry won't fix,** such as a quota or login problem, or nobody answers an interactive author for `humanWaitSec`.
- **An agent may still be working,** because Paradev lost contact with it or couldn't close its terminal. A resume closes that terminal first, and is refused while it can't.
- **A push fails.** Fix the cause and resume. The stage goes again with the error in its context.
- **The steward needs you.** See "The steward".

A plain `resume` after any pause but an approval runs the stage again from where it stopped, with a fresh budget of attempts. A steward paused while watching goes back to watching.

**An author that had finished isn't launched again.** If the stage stopped during its checks or its reviewers, such as on a reviewer's quota, the resume goes on from the checks. The author does go again if a reviewer asked for changes or was blocked, or if you resume with a `--note` or changed the worktree.

## The steward

The last stage watches the run's PR, every `watchSec` seconds, until it merges or closes. Each of these is one visit for its author, and a visit's work is pushed to the PR:

- **CI fails** on the head the run pushed, once every check has finished, apart from jobs that wait for someone's approval. Only the newest run of each check counts. A cancelled job counts as failed, because that's how GitHub reports one that ran over its time limit. A visit answers every failure of that push. If the visit leaves the head unchanged and CI still fails, the run pauses instead.
- **Someone with a role on the repo comments,** or a bot does, in a review, inline or in the conversation. The role is GitHub's: owner, member or collaborator. Anyone can comment on a public repo's PR, and the author runs with permission prompts off, so the driver skips everyone else. To pass on a stranger's comment, quote it in a `/superpipe` comment of your own. Each comment is handed to one visit. The author fixes the code where the comment is right, and otherwise replies on the PR to say why. Its prompt allows replying, and nothing else, on GitHub.
- **The base branch moves.** The driver rebases the branch onto it, keeping the history linear, and runs the green gate before the push. A gate that fails is a visit. So is a rebase that conflicts: the author resolves each conflicting commit in turn, editing only the conflicted files, and the driver continues the rebase after each.
- **Your own commits fail the green gate.** The driver runs it on commits and edits you make at a pause or with the driver stopped, before it pushes them. What fails isn't pushed until a visit has fixed it.

A pause, a crash or a `--goto` in the middle of that rebase abandons it, resolutions and all. The branch goes back to the PR's head, and the watch starts the rebase over.

**To ask the steward something on your own PR, start the comment with `/superpipe`.** It comments through `gh` as you, so it skips every other comment from your account: otherwise it would answer itself. A comment that mentions `/superpipe` further in isn't a request.

The run pauses when:

- **Someone else pushes to the branch.** Bring their commits into the worktree, then resume.
- **Someone takes commits back from the branch,** by resetting it on origin. The pause gives a command to put them back on the PR, and one to drop them from the run too.
- **A rebase conflicts in a file git can't mark,** a binary file or one deleted on one side. Rebase it by hand and resume, and the driver pushes the result once it passes the green gate.
- **You edit the worktree while it watches.** Finish, then resume: your changes become their own commit, pushed to the PR. If you stop the driver first, `resume` does the same without the pause. The exception is a driver stopped while its green gate ran: `resume` then asks you to commit or remove what's uncommitted, as the gate's commands could have left it. An edit you make while the gate runs is undone with whatever those commands leave, and the log names a copy. Switching the worktree to another branch pauses it too, until you switch back.
- **`gh` fails five times running,** or the PR stays open for `watchDays` days. Resuming watches as long again.

An edit to a comment after a visit has seen it goes unseen.

**After the PR merges,** archive the run's workspace, then delete its branch:

```bash
paradev workspaces archive <ws-id> --local     # the workspace line of `superpipe status <id>`
git -C <repo> branch -D <branch>               # -D: a rebase or squash merge leaves the branch's own commits off main
```

- **Before you delete the branch, read the run's last lines.** If the PR merged or closed while the steward was working, that visit's commits aren't pushed. The `PR merged` line names them.
- The archive hides the workspace at once, but the host deletes its worktree folder only after its retention setting, 1 day by default. It saves uncommitted changes to `refs/paradev/archived/<ws-id>` first, and keeps the branch (`paradev workspaces archive --help`, CLI 2.0.23).
- The branch delete is refused until the worktree is gone, so run it once the host has deleted the workspace. To remove it now instead, run `paradev workspaces delete <ws-id> --local` in place of the archive: that loses uncommitted changes and can't be undone.
- Paradev gives a worktree's removal 120 seconds ([workspace-cleanup.ts](https://github.com/ParadevAI/Paradev/blob/desktop-v2.0.23/packages/host-service/src/trpc/router/workspace-cleanup/workspace-cleanup.ts), read 25 Dec 2026), and a worktree with a full pnpm install can take longer. If a delete fails with "Failed to verify worktree removal", run it again: the workspace stays put and can be retried.

## Supervision

The driver watches an agent with `agents wait`. It polls instead for any agent that reports no state within a minute of its launch, and logs "reports no state hooks" when it does.

Polling looks for the verdict file, checks `terminals list` for an exited process, and treats a screen unchanged for `limits.stallSec` as idle. The stock Claude and Codex presets bypass permission prompts, so a quiet screen is normally not a prompt.

- **Claude Code's removal safety check still prompts under bypass mode.** It once fired on a command with no removal in it. Unanswered, it times out after about two minutes and denies the command.
- **While agents, gates or setup run, the driver keeps the Mac from idle sleep,** with `caffeinate`. Sleep drops an agent's connection mid-turn, and stalls a gate. It doesn't stop sleep you ask for, and nothing holds the Mac awake while the run is paused or the steward is only watching.

Test any agent through the driver's real supervision code:

```bash
superpipe probe --workspace <ws-id> --agent claude --model fable --effort low
superpipe probe --workspace <ws-id> --agent claude --mode idle --stall-sec 30   # exercises the idle nudge
superpipe probe --workspace <ws-id> --agent <row-uuid> --mode idle              # a custom row: nudged, then a verdict
```

## Stop using superpipe

Nothing in a repo depends on superpipe, so stopping is local to your machine:

- **Remove the command and the clone:** `npm rm -g superpipe`, then delete the clone.
- **Remove your folder:** `rm -rf ~/.superpipe`. It holds your config, templates, prompts, profiles, failed profile checks' logs, and every run's state and logs.
  - A profile check killed mid-run leaves its worktree registered in the repo. `git worktree prune` clears that once the folder is gone.
- **Claude Code's bypass warning:** accepting it applies to every folder, not only superpipe's work. To be asked again, remove `skipDangerousModePermissionPrompt` from `~/.claude/settings.json`.
- **Workspaces and branches:** a run's Paradev workspace and branch are ordinary ones. Archive them as you would any other.
- **Deny rules:** these sit in a worktree's `.claude/settings.local.json` only while a pipeline agent is running. A driver stopped mid-turn, by Ctrl-C or a crash, leaves them until the run's next `resume`. For a run you abandon that way, resume it once or delete them from the file.

## Tests

```bash
npm run typecheck
bash test/matrix.sh                       # every configuration, eight at a time (JOBS=4 for four), with a pass/fail table
bash test/smoke.sh                        # a run through a template of its own, against a fake paradev binary
bash test/config.sh                       # superpipe config: what a profile, config and template resolve to, and what's refused
bash test/profile.sh                      # superpipe profile: build with a fake Claude, check, export and import
bash test/demo.sh                         # the README's quick start: demo.sh, then a run on the project it makes
node --test test/pr-reading.test.mjs      # the rules for which checks and comments on the PR the steward answers
node --test test/check-target.test.mjs    # which jumps between stages need --approve
FAKE_MODE=steward-comments bash test/smoke.sh   # one mode; smoke.sh's header says what each covers
```

`test/matrix.sh` holds the full list of configurations, and a GitHub Action (`test.yml`) runs it on Linux on every push. The smoke's agents have no state hooks, so the driver polls; `FAKE_HOOKLESS=` (empty) exercises the `agents wait` path. A shell test that passes deletes its temporary files, and one that fails says where they are.

**Upstream:** a daily GitHub Action runs `test/upstream.mjs` against the newest Paradev CLI and Claude Code. It checks that every paradev command and flag superpipe passes still exists, that Claude Code still has the tools the deny rules name and the bypass-warning setting `start` reads, and that the trust keys `start` reads are unchanged. A failure opens or updates one issue labelled `upstream`. The file's header shows how to run it against your own versions.
- It sees the newest releases, not the versions on your Mac. Codex's models need a login, so `start` checks those.
- GitHub turns off a public repo's scheduled workflows after 60 days without activity ([GitHub's docs](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows), read 24 Dec 2026). `gh workflow enable upstream.yml` turns it back on.

**For changes to superpipe itself,** `git config core.hooksPath .githooks` runs the typecheck before each commit.

If the checkout has a gitignored `private/terms` file, one extended regex per line, the hooks also refuse a commit whose diff, message, author or committer matches one of them.

## What has run for real

This driver has taken a brief through every stage of the default template to a merged PR, including a conflict with the base branch that the steward resolved. That run finished on 24 Dec 2026, with Paradev CLI 2.0.11, Codex 0.171.0, GLM as `glm-5.3-flash[1m]`, and Claude Code 2.1.353 to 2.1.358, which updated itself twice during the run. The superpipe before it opened real PRs on both spec formats, in monorepos and single-package repos.

Still unverified, or not enforced:

- **Nobody but the maintainer has run this driver yet.**
- **Nothing outside the worktree is enforced, for any agent.** The rules against it are in the prompts only.
- **Codex's `blocked` state** is unverified on the `agents wait` path. A Codex agent stuck on a question may look busy until the stage timeout.
- **The CLI is beta.** `paradev schema` dumps the command tree as JSON; diff it after an update.

## Writing the README and this reference

State only what superpipe itself does, or what has run through it, with a date. For a fact another tool owns, such as a model name, a limit or a flag, link the page that owns it, and date what you read there.

**The README is for a developer who's comfortable with a terminal but has never seen superpipe.** They want it working, then they want to do one useful thing with it. How it works, and why, goes in this reference.

- **Order:** what superpipe is and when to use it, prerequisites with a command to check each one, the quick start, the core concepts, common tasks titled by goal, then troubleshooting.
- **Commands** are complete and work when pasted. Say which folder or file each one belongs in, show the expected output, and mark every placeholder, saying where to get its real value.
- **One recommended way to do each thing.** Mention an option only if the reader has to set it. Leave edge cases, full option lists and design reasons to this reference, with a link where it helps.
- **Warnings** are for data loss, security or cost, each right before the step it applies to.
- **Troubleshooting** covers only failures a newcomer is likely to hit, listed by the exact error or symptom.
- **Wording:** short paragraphs. Define a superpipe term in the sentence where it first appears, and use the same term throughout. No "simply", "just" or "obviously".
- **After a big change,** have a fresh agent follow the README with nothing else to go on, and fix what stops it.

## Deliberate choices

- **Stages come from a template, and nothing an author wrote is thrown away** (`docs/adr/0003-templates-and-keeping-the-tree.md`).
- **Each stage starts clean from committed work**, never from the previous agent's transcript (no `--from-terminal`). Inheriting another model's reasoning defeats the point of using a different model.
- **Bugs found in review go back to tests by default** (see the `review.review.md` prompt), so a fix arrives with a failing test first.
  - A bug no automated test can reach goes to implement. That's one on a surface the spec checks by hand, or that the repo's instructions put out of test reach.
  - A tests stage sent one anyway leaves its tests as they are and advances. The defect reaches implement with the reviewers' reasons.
- **No git hooks on driver commits.** The driver runs your checks itself. A commit hook failing or hanging mid-run would wedge it with no agent around to fix things, and a hook that runs the tests can never pass the tests stage's deliberately red commit. `--no-verify` isn't enough, because it still runs `prepare-commit-msg`, which lefthook installs. So the driver commits with `core.hooksPath` pointed at `/dev/null`. The green gate runs every check on an agent's work before it's pushed, and pre-push hooks still run.
- **Pipeline Claude agents can't start work that outlives their turn.** Around each launch, and each batch of parallel reviewers, the driver merges deny rules for `Agent`, `Monitor`, `Workflow`, `CronCreate` and `Bash(run_in_background:true)` into the worktree's `.claude/settings.local.json`. It removes them as soon as those agents finish, so your own sessions there are restricted only while those agents run, or after a Ctrl-C until the next `resume`.
  - **It only writes the file where git ignores it,** because an untracked file would fail every write policy. Otherwise it logs a skip.
  - **A command moved to the background on timeout isn't covered.** `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` would cover it, but combined with these denies it removed Bash in testing.
- **The contract wins over every other instruction an agent loads,** the repo's and the user's alike (rule 9 in `prompts/_contract.md`).
