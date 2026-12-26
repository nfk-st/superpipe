#!/usr/bin/env bash
# superpipe against a temporary home and repo, with no Paradev and no network.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); P=$(dirname "$HERE"); T=$(mktemp -d)
export PIPELINE_HOME=$T/home
REPO=$T/repo H=$PIPELINE_HOME
mkdir -p $REPO $H/repos $H/templates && cd $REPO && git init -q -b main && git config user.email t@t && git config user.name t
# Profiles match on remoteKey, so this scp form must match the profile's https one.
git remote add origin git@github.com:Acme/Widget.git
# Agent trust, keyed by the main checkout's real path.
export PIPELINE_CLAUDE_CONFIG=$T/claude.json PIPELINE_CODEX_CONFIG=$T/codex.toml PIPELINE_AGY_CONFIG=$T/agy.json
echo "{ \"projects\": { \"$(pwd -P)\": { \"hasTrustDialogAccepted\": true } } }" > $PIPELINE_CLAUDE_CONFIG && echo '{ "projects": {} }' > $T/claude-untrusted.json
printf '[projects."%s"]\ntrust_level = "trusted"\n' "$(pwd -P)" > $PIPELINE_CODEX_CONFIG
printf 'model = "x"\n\n[projects."%s"]\ntrust_level = "trusted"\n' "$(dirname "$(pwd -P)")" > $T/codex-untrusted.toml # a trusted parent must not count
ln -s "$(pwd -P)" $T/repo-link && echo "{ \"trustedWorkspaces\": [\"$T/repo-link\"] }" > $PIPELINE_AGY_CONFIG # matched by its real path
echo "{ \"colorScheme\": \"dark\", \"trustedWorkspaces\": [\"$(dirname "$(pwd -P)")\"] }" > $T/agy-untrusted.json # and here a parent mustn't count
# Through a symlink, as `npm link` installs it.
mkdir -p $T/bin && ln -s $P/bin/superpipe $T/bin/superpipe
pipeline() { $T/bin/superpipe "$@"; }
# macOS's caffeinate, logging each hold on the Mac and how it ended: released by the driver, or with the process -w
# names, as the real one does.
cat > $T/bin/caffeinate <<'SH'
#!/bin/sh
echo start >> "$FAKE_ROOT/caffeinate.log"
trap 'echo stop >> "$FAKE_ROOT/caffeinate.log"; exit 0' TERM
while kill -0 "$3" 2>/dev/null; do sleep 1 & wait $!; done
echo gone >> "$FAKE_ROOT/caffeinate.log"
SH
# Claude Code, which start only looks for. Then a program that is only Paradev's wrapper, which looks past itself.
printf '#!/bin/sh\nexit 0\n' > $T/bin/claude
printf '#!/bin/bash\n# Superset agent-wrapper v5\nexit 127\n' > $T/bin/wrapped-cli
chmod +x $T/bin/claude $T/bin/wrapped-cli
# Codex's own model catalog, as `codex debug models` prints it. With no catalog file it fails, as Codex logged out does.
cat > $T/bin/codex <<'SH'
#!/bin/sh
[ "$1 $2" = 'debug models' ] && [ -e "$FAKE_CODEX_MODELS" ] && exec cat "$FAKE_CODEX_MODELS"
echo 'Error: not logged in' >&2; exit 1
SH
export FAKE_CODEX_MODELS=$T/codex-models.json
echo '{ "models": [
  { "slug": "gpt-6-sol", "visibility": "list", "supported_reasoning_levels": [{ "effort": "high" }, { "effort": "max" }, { "effort": "ultra" }] },
  { "slug": "gpt-6-internal", "visibility": "hide", "supported_reasoning_levels": [{ "effort": "max" }] },
  { "slug": "gpt-6-luna", "visibility": "list", "supported_reasoning_levels": [{ "effort": "low" }, { "effort": "max" }] } ] }' > $FAKE_CODEX_MODELS
# Antigravity's model list, as `agy models` prints it: a line per model and effort, the effort a suffix on the id. With
# no list it fails, standing in for a logged-out agy, which hangs instead.
cat > $T/bin/agy <<'SH'
#!/bin/sh
[ "$1" = models ] && [ -e "$FAKE_AGY_MODELS" ] && exec cat "$FAKE_AGY_MODELS"
echo 'Error: not logged in' >&2; exit 1
SH
export FAKE_AGY_MODELS=$T/agy-models.txt
# With a zero-width space after one id, and a line with no name, both of which Paradev's own parser drops.
printf 'Available models:\ngemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-4-neon-xhigh\342\200\213\tGemini 4 Neon (xHigh)\nclaude-sonnet-4-6\tClaude Sonnet 4.6\nstray-id\t\n' > $FAKE_AGY_MODELS
chmod +x $T/bin/caffeinate $T/bin/codex $T/bin/agy && export PATH=$T/bin:$PATH
# An editor git opens for the driver would wait on a terminal nobody watches.
export GIT_EDITOR=false
fails=0
expect() { local what=$1; shift; if "$@"; then echo "ok   $what"; else echo "FAIL $what"; fails=$((fails + 1)); fi; }
refused() { local why=$1; shift; ! "$@" > $T/refused.log 2>&1 && grep -qF -- "$why" $T/refused.log; }
json() { jq -e "$1" "$2" > /dev/null; }
stage() { jq -e "$2" <(jq ".stages[] | select(.id == \"$1\")" "$3") > /dev/null; }

cat > $H/repos/widget.json <<'JSON'
{ "remote": "https://github.com/acme/widget", "setup": "mkdir -p node_modules",
  "commands": { "test": "sh tests/add.test.sh", "checks": ["true"] },
  "paths": { "spec": ["docs/specs/{slug}.md"], "specDoc": "docs/specs/{slug}.md", "tests": ["**/tests/**"], "changelog": ["CHANGELOG.md"] },
  "stages": { "implement": { "checks": ["test -s src/add.sh"] } } }
JSON
cat > $H/config.json <<'JSON'
{ "stages": { "implement": { "author": { "agent": "glm" } }, "review": { "reviewers": [{ "agent": "codex" }] } },
  "limits": { "stallSec": 1 } }
JSON

# ── config ──
pipeline config --repo $REPO > $T/config.json
expect 'config finds the profile through another form of the remote, and walks the default template' \
  json '[.stages[].id] == ["grill","spec","approve-spec","tests","implement","review","approve-ship","ship","steward"]' $T/config.json
expect "an operator's author replaces the template's, model and all" stage implement '.author == {"agent":"glm"}' $T/config.json
expect "and the template's other keys for that stage stay" stage implement '.timeoutSec == 5400 and .gate == "green" and .commitType == "feat"' $T/config.json
expect "the operator's reviewers replace the template's" stage review '.reviewers == [{"agent":"codex"}]' $T/config.json
expect "the profile's checks land on their stage" stage implement '.checks == ["test -s src/add.sh"]' $T/config.json
expect 'the operator limits merge key by key over defaults.json' json '.limits.stallSec == 1 and .limits.maxTransitions == 25' $T/config.json
expect 'the approval stages are human, and spec pauses before a revert to it' \
  json '([.stages[] | select(.human) | .id] == ["approve-spec","approve-ship"]) and (.stages[] | select(.id == "spec") | .approveRevert == true)' $T/config.json
expect 'grill, first, talks with the human' stage grill '.interactive == true' $T/config.json
expect 'steward, last, watches the PR' stage steward '.watch == "pr"' $T/config.json

# A copy of the home with one of its files changed by a jq filter: alt <name> <file in the home> <filter>
alt() { rm -rf $T/$1; cp -R $H $T/$1; jq "$3" $H/$2 > $T/$1/$2; }
using() { local home=$1; shift; PIPELINE_HOME=$T/$home pipeline "$@"; }

alt nopush repos/widget.json '. + { "ship": { "push": false } }'
using nopush config --repo $REPO > $T/nopush.json
expect 'with pushing off there is no PR to watch, so the run ends at ship' json '[.stages[].id][-2:] == ["approve-ship","ship"]' $T/nopush.json

alt openspec repos/widget.json '. + { "preset": "openspec" } | del(.paths.spec, .paths.specDoc)'
using openspec config --repo $REPO > $T/openspec.json
expect "the openspec preset supplies the spec paths" json '.paths.specDoc == "openspec/changes/{slug}/"' $T/openspec.json
expect "and its checks land on spec" stage spec '.checks[1] == "openspec validate {slug} --type change --strict"' $T/openspec.json
expect "while the profile's own implement checks replace the preset's" stage implement '.checks == ["test -s src/add.sh"] and .forbiddenExcept == ["openspec/changes/{slug}/tasks.md"]' $T/openspec.json

# ── refusals ──
alt p-gates repos/widget.json '. + { "gates": {} }'
expect 'a profile that sets gates is refused' refused 'sets gates' using p-gates config --repo $REPO
alt p-template repos/widget.json '. + { "template": "default" }'
expect 'and so is one that picks the template' refused 'sets template' using p-template config --repo $REPO
alt p-lineup repos/widget.json '.stages.spec = { "author": { "agent": "claude" } }'
expect 'and so is one that sets a lineup' refused 'sets stages.spec.author' using p-lineup config --repo $REPO
alt p-gate repos/widget.json '.stages.tests = { "gate": "green" }'
expect "and so is one that changes a stage's gate" refused 'sets stages.tests.gate' using p-gate config --repo $REPO
alt nostage config.json '.stages.deploy = { "author": { "agent": "claude" } }'
expect 'an override for a stage the template lacks is refused' refused 'has no stage "deploy"' using nostage config --repo $REPO
alt typo config.json '.stages.review = { "reviewer": [{ "agent": "codex" }] }'
expect 'and so is an override key no stage has' refused 'unknown key(s) reviewer' using typo config --repo $REPO
alt badtop config.json '. + { "limit": { "stallSec": 9 } }'
expect 'and so is a misspelt key at the top of the operator config' refused 'config.json has unknown key(s) limit' using badtop config --repo $REPO
alt badlimit config.json '.limits.stalSec = 9'
expect 'or inside its limits' refused "config.json's limits has unknown key(s) stalSec" using badlimit config --repo $REPO
alt o-preset config.json '. + { "preset": "openspec" }'
expect "or one only a profile's would be read" refused 'config.json has unknown key(s) preset' using o-preset config --repo $REPO
alt p-ship repos/widget.json '. + { "ship": { "draftPR": false } }'
expect "and so is one in a profile's ship" refused "widget.json's ship has unknown key(s) draftPR" using p-ship config --repo $REPO
alt p-noship repos/widget.json '. + { "ship": false }'
expect "or a ship that isn't an object, which would push all the same" refused '"ship" must be an object' using p-noship config --repo $REPO
alt notemplate config.json '. + { "template": "nope" }'
expect 'an unknown template is refused' refused 'No template named "nope"' using notemplate config --repo $REPO
alt notest repos/widget.json 'del(.commands.test)'
expect 'a profile missing its test command is refused' refused 'is missing commands.test' using notest config --repo $REPO
alt preset repos/widget.json '. + { "preset": "rst" }'
expect 'and so is an unknown preset' refused 'has preset "rst"' using preset config --repo $REPO
alt badfatal config.json '. + { "fatalPhrases": ["quota", " "] }'
expect 'an empty fatal phrase is refused, since it would match every screen' refused 'fatalPhrases must be a list of non-empty strings' using badfatal config --repo $REPO
git remote set-url origin git@github.com:acme/other.git
expect 'a repo with no profile for its remote is refused' refused 'whose "remote" is github.com/acme/other' pipeline config --repo $REPO
git remote set-url origin git@github.com:Acme/Widget.git

# ── the operator's own templates ──
# tpl <name> <template JSON>: a home whose operator picks that template, which lives in the home.
tpl() { alt "t-$1" config.json ". + { \"template\": \"$1\" } | del(.stages)"; echo "$2" > $T/t-$1/templates/$1.json; }
tpl mine '{ "stages": [ { "id": "implement", "author": { "agent": "codex" }, "writes": ["**"], "gate": "green" }, { "id": "check", "human": true } ] }'
using t-mine config --repo $REPO > $T/mine.json
expect "the operator's own template replaces the default, and the profile's checks still land" \
  json '[.stages[].id] == ["implement","check"] and .stages[0].checks == ["test -s src/add.sh"]' $T/mine.json
tpl dup '{ "stages": [ { "id": "implement", "author": { "agent": "codex" } }, { "id": "implement", "human": true } ] }'
expect 'a template with two stages of one id is refused' refused 'has two stages called implement' using t-dup config --repo $REPO
tpl badid '{ "stages": [ { "id": "Build Step", "author": { "agent": "codex" } } ] }'
expect 'and so is a stage id that is not lowercase words' refused '"Build Step" isn'"'"'t one' using t-badid config --repo $REPO
tpl badkey '{ "stages": [ { "id": "implement", "author": { "agent": "codex" }, "gates": "green" } ] }'
expect 'and so is a key no stage has' refused 'unknown key(s) gates' using t-badkey config --repo $REPO
tpl human '{ "stages": [ { "id": "implement", "human": true, "author": { "agent": "codex" } } ] }'
expect 'and so is a human stage with an author' refused "is a human stage, so it can't have an author" using t-human config --repo $REPO
tpl noagent '{ "stages": [ { "id": "implement", "gate": "green" } ] }'
expect "and so is a stage that is neither human nor has an agent" refused 'has no author or reviewers' using t-noagent config --repo $REPO
tpl chat '{ "stages": [ { "id": "implement", "reviewers": [{ "agent": "codex" }], "interactive": true } ] }'
expect 'and so is an interactive stage with no author to talk' refused 'is interactive, so it needs an author' using t-chat config --repo $REPO
tpl watchtrue '{ "stages": [ { "id": "implement", "author": { "agent": "codex" }, "watch": true } ] }'
expect 'and so is a watch other than "pr"' refused 'has watch true; use "pr"' using t-watchtrue config --repo $REPO
tpl watchnobody '{ "stages": [ { "id": "implement", "reviewers": [{ "agent": "codex" }], "watch": "pr" } ] }'
expect 'and a watch with no author to act on it' refused 'watches the PR, so it needs an author' using t-watchnobody config --repo $REPO
tpl watchfirst '{ "stages": [ { "id": "implement", "author": { "agent": "codex" }, "watch": "pr" }, { "id": "check", "human": true } ] }'
expect 'and a watch with a stage after it, which would never run' refused 'so it must be the last stage' using t-watchfirst config --repo $REPO
tpl amber '{ "stages": [ { "id": "implement", "author": { "agent": "codex" }, "gate": "amber" } ] }'
expect 'and so is a gate other than red or green' refused 'has gate "amber"' using t-amber config --repo $REPO
tpl tset '{ "stages": [ { "id": "implement", "author": { "agent": "codex" }, "writes": ["{paths.tset}"] } ] }'
expect 'and so is a path the profile has no name for' refused 'uses {paths.tset}' using t-tset config --repo $REPO

# ── a run, through a template of the operator's, against a fake Paradev ──
# FAKE_MODE=faults: a setup that fails once, a stale verdict before the first launch, a driver killed while spec's
#   reviewer runs, an author who blocks mid-revision, a quota death at tests, then a driver commit that fails, which
#   is sent on to tests. Each is resumed. Then a second run whose failed setup is fixed by renaming its first stage.
# FAKE_MODE=authorrevert: tests has approveRevert. Implement's author reverts to tests with a draft, which waits for
#   approval; review's revert waits too, and the human sends that one to implement instead.
# FAKE_MODE=reviewfail: spec's reviewer dies on a quota twice. A plain resume mustn't pay for spec's author again, and
#   one with a note must. The tests reviewer blocks after review's revert; resumed, a reviewer commits behind the
#   driver's back.
# FAKE_MODE=greentests: tests that pass with no implementation, which the red gate must refuse. The human sends the run
#   on to implement anyway.
# FAKE_MODE=flaky: the test command fails once where it should pass; the green gate's re-run must absorb it.
# FAKE_MODE=hang: a test command that never ends, in a process its shell started. The limit, two seconds here, must end
#   it, and the red gate must not take that for failing tests. Then the driver alone is interrupted while it runs, and
#   the resume goes on from the gate.
# FAKE_MODE=rewrites: a check that passes but edits a tracked file, as a formatter would, which the green gate must refuse.
# FAKE_MODE=specrevise: spec's reviewer asks for three revisions, and the first revision also edits outside spec's
#   paths, so its retry must still carry the round's reason. The person's Claude settings are unreadable when the
#   first author's deny rules come off, until the first reviewer runs. specrevise-forever never accepts.
# FAKE_MODE=badrevert: implement's first author, with no code written, reverts forward to review. The nudge must
#   correct it to tests, where the red gate must still gate.
# FAKE_MODE=watchfail (with the wait strategy): watching one reviewer throws while the other is still at work.
# FAKE_MODE=interrupt: Ctrl-C while implement's author is mid-draft, then a resume.
# FAKE_MODE=cap: a cap of six stage runs pauses the run at implement, where the human commits a test; the resume's
#   fresh count gets it to DONE.
# FAKE_MODE=route: review's reviewers name different stages, and tests pass the defect on to implement unchanged.
# FAKE_MODE=noverdict: spec's author never writes a verdict, over a screen full of billing, 401 and quota words. Its
#   first attempt leaves an invalid one, and ignores the ask to rewrite it. Then Paradev loses contact with one author,
#   and can't close the next one's terminal.
# FAKE_MODE=noignore: .claude/settings.local.json isn't ignored, so the driver must leave it alone.
# FAKE_MODE=symlink: the worktree's .claude is a symlink until the approval pause, then its settings file is. Either
#   way the settings are shared, so the driver must leave them alone.
# FAKE_MODE=openspec|openspec-bad|openspec-livespec: a profile on the openspec preset, with the real openspec CLI. A
#   living spec reaches origin only, which start must see, and in openspec mode so does the run's own proposal, which
#   the spec author must start from. openspec-bad's first spec fails validate, and its second
#   implement turn writes no tasks.md. openspec-livespec's first implement turn edits the living spec.
# FAKE_MODE=ship: on a branch --branch names, ship pushes to a remote that's missing at first, then opens a title-only
#   PR through a fake gh, and the run waits at approve-merge. Sent back through ship, the run pushes to that PR rather
#   than opening another. Every other mode has push off, and takes the slug as its branch.
# FAKE_MODE=steward: a steward stage last, watching the PR through a fake gh. CI fails on ship's head, and the steward
#   sends the run back to implement. Back at steward, its next visit changes nothing, which pauses the run. Resumed, it
#   fixes the code. GitHub reports the old head for a moment, then CI passes and the PR merges. steward-idle's PR first
#   has someone else's push on it, then passes CI and never merges, until the watch runs out, twice. steward-comments'
#   PR gets comments while CI runs, one of them a /superpipe request from the person gh runs as, then a reply in a thread, then CI fails alongside a new comment; the steward answers
#   each as a visit, and the PR merges. steward-rebase's main moves under the PR four times: cleanly; in a way the
#   rebased branch fails the gate on, which the steward fixes; with conflicts at two stops, which the steward resolves
#   turn by turn; then with one it blocks on. The human starts a rebase and leaves it, the driver dies mid-turn, and a
#   turn aborts the rebase itself. The human rebases by hand while someone else pushes to the PR, which the driver's
#   push mustn't replace. steward-unmarked's main moves three times: with a conflict the steward first sends back to
#   ship, then resolves; then with conflicts git can't mark, at a rebase's first stop and at a later one, which pause.
#   steward-steer's driver runs in the background, watching CI that never finishes, until the human steers the run
#   back to implement. Its change passes CI, and the PR merges.
# FAKE_MODE=interactive: an interactive grill stage first, whose author asks the human a question and stops. A few polls
#   later the human has answered, and it writes the brief every later stage gets. interactive-silent's human never
#   answers.
# FAKE_FATAL=<phrase>, with faults: the operator's fatalPhrases has it, and the quota death prints it in capitals
#   instead of Z.ai's words. FAKE_QUOTA=claude, with faults: it prints Claude Code's per-model limit instead.
# Every mode but those that stop earlier has the human edit the spec at the approval pause.
# FAKE_NO_WAIT (set by default) hides `agents wait`, so the driver polls; FAKE_NO_WAIT= gives it the wait strategy.
# Every mode sends the run back from review to tests, which must keep implement's work in the tree. Spec's reviewer
# and ship's author switch branch where nothing after them would bring the run back, which mustn't take it off its own.
export REPO FAKE_ROOT=$T/root PARADEV_BIN=$HERE/fake-paradev.mjs PIPELINE_POLL_MS=${PIPELINE_POLL_MS:-200} FAKE_NO_WAIT=${FAKE_NO_WAIT-1}
mkdir -p $FAKE_ROOT
alt run config.json '. + { "template": "smoke" } | del(.stages)'
cat > $T/run/templates/smoke.json <<'JSON'
{ "stages": [
  { "id": "spec", "author": { "agent": "claude" }, "reviewers": [{ "agent": "claude" }], "writes": ["{paths.spec}"], "commitType": "docs" },
  { "id": "approve-spec", "human": true },
  { "id": "tests", "author": { "agent": "codex", "model": "gpt-6-sol", "effort": "max" }, "reviewers": [{ "agent": "glm" }], "writes": ["{paths.tests}"], "gate": "red", "commitType": "test" },
  { "id": "implement", "author": { "agent": "codex" }, "writes": ["**"], "forbids": ["{paths.spec}", "{paths.tests}"], "gate": "green", "commitType": "feat" },
  { "id": "review", "reviewers": [{ "agent": "claude" }, { "agent": "codex" }], "gate": "green" },
  { "id": "ship", "author": { "agent": "claude" }, "writes": ["{paths.changelog}"], "gate": "green", "pr": true } ] }
JSON
case "${FAKE_MODE:-}" in
  ship|steward*) ln -s $HERE/fake-gh.mjs $T/bin/gh && export FAKE_GH=$T ;;
  *) jq '.ship.push = false' $T/run/config.json > $T/config-ship.json && mv $T/config-ship.json $T/run/config.json ;;
esac
if [ "${FAKE_MODE:-}" = ship ]; then
  jq '.stages += [{ "id": "approve-merge", "human": true }]' $T/run/templates/smoke.json > $T/smoke.json && mv $T/smoke.json $T/run/templates/smoke.json
  jq '.ship.prBody = "none"' $T/run/config.json > $T/config-ship.json && mv $T/config-ship.json $T/run/config.json
fi
case "${FAKE_MODE:-}" in steward*)
  jq '.stages += [{ "id": "steward", "author": { "agent": "claude" }, "watch": "pr", "writes": ["**"], "forbids": ["{paths.spec}", "{paths.tests}"], "gate": "green", "commitType": "fix" }]' $T/run/templates/smoke.json > $T/smoke.json && mv $T/smoke.json $T/run/templates/smoke.json
  # steward-idle's watch runs out after about two seconds.
  jq --argjson days "$([ $FAKE_MODE = steward-idle ] && echo 0.00002 || echo 7)" '.limits.watchSec = 0.2 | .limits.watchDays = $days' $T/run/config.json > $T/config-watch.json && mv $T/config-watch.json $T/run/config.json
esac
if [ "${FAKE_MODE:-}" = authorrevert ]; then
  jq '(.stages[] | select(.id == "tests")).approveRevert = true' $T/run/templates/smoke.json > $T/smoke.json && mv $T/smoke.json $T/run/templates/smoke.json
fi
case "${FAKE_MODE:-}" in interactive*)
  jq '.stages = [{ "id": "grill", "author": { "agent": "claude" }, "interactive": true }] + .stages' $T/run/templates/smoke.json > $T/smoke.json && mv $T/smoke.json $T/run/templates/smoke.json
esac
if [ "${FAKE_MODE:-}" = interactive-silent ]; then
  # Every wait for its human runs three seconds. The stage's own limit gives a wait a part of a millisecond, as rounding can.
  jq '.limits.humanWaitSec = 3 | .limits.defaultTimeoutSec = 3600.0001' $T/run/config.json > $T/config-silent.json && mv $T/config-silent.json $T/run/config.json
fi
if [ "${FAKE_MODE:-}" = cap ]; then
  jq '.limits.maxTransitions = 6' $T/run/config.json > $T/config-cap.json && mv $T/config-cap.json $T/run/config.json
fi
TESTCMD='sh tests/add.test.sh'
# Only once the suite would pass, so the red gate never trips the marker.
if [ "${FAKE_MODE:-}" = flaky ]; then TESTCMD="sh tests/add.test.sh && { [ -e $T/flaked ] || { touch $T/flaked; exit 1; }; }"; fi
if [ "${FAKE_MODE:-}" = hang ]; then
  echo "echo \$\$ >> $T/hung-pids; exec sleep 97" > $T/hang.sh
  TESTCMD="if [ -e $T/unhung ]; then sh tests/add.test.sh; else sh $T/hang.sh & wait; fi"; export PIPELINE_COMMAND_LIMIT_MS=2000
fi
# Once main has src/needs-fix, add.sh must change to pass.
if [ "${FAKE_MODE:-}" = steward-rebase ]; then TESTCMD='sh tests/add.test.sh && { [ ! -e src/needs-fix ] || grep -q fixed src/add.sh; }'; fi
SETUP='echo installing; mkdir -p node_modules'
if [ "${FAKE_MODE:-}" = faults ]; then
  SETUP="[ -e $T/setup-failed ] || { touch $T/setup-failed; echo boom; exit 1; }; $SETUP; mkdir -p .pipeline/run; echo '*' > .pipeline/run/.gitignore; echo '{\"stage\":\"spec\",\"verdict\":\"advance\",\"summary\":\"stale\",\"reason\":\"stale\"}' > .pipeline/run/verdict-spec-author.json"
fi
# A settings file of the repo's own, which the driver's deny rules must merge into and leave behind.
echo '{ "permissions": { "deny": ["WebFetch"] }, "env": { "KEEP": "1" } }' > $T/seed-claude-local.json
case "${FAKE_MODE:-}" in
  noignore) ;;
  symlink) mkdir -p $T/shared-claude && cp $T/seed-claude-local.json $T/shared-claude/settings.local.json; SETUP="$SETUP; ln -s $T/shared-claude .claude" ;;
  *) SETUP="$SETUP; mkdir -p .claude; cp $T/seed-claude-local.json .claude/settings.local.json" ;;
esac
# setupReadyFile: the fake's workspace create writes it, standing in for a repo's own setup script running in the background.
# The second check passes only if {base} became a real commit under HEAD. The third leaves a file git doesn't ignore.
jq --arg setup "$SETUP" --arg test "$TESTCMD" --arg remote $T/origin.git '.setup = $setup | .setupReadyFile = "node_modules/.setup-done" | .commands.test = $test | .commands.checks += ["git merge-base --is-ancestor {base} HEAD", "echo left > left-behind.txt"] | .remote = $remote' $H/repos/widget.json > $T/run/repos/widget.json
if [ "${FAKE_MODE:-}" = rewrites ]; then
  jq '.commands.checks += ["echo reformatted >> src/add.sh"]' $T/run/repos/widget.json > $T/widget.json && mv $T/widget.json $T/run/repos/widget.json
fi
if [ -n "${FAKE_FATAL:-}" ]; then
  jq --arg p "$FAKE_FATAL" '.fatalPhrases = [$p]' $T/run/config.json > $T/config-fatal.json && mv $T/config-fatal.json $T/run/config.json
fi
OS=; SPECFILE=docs/specs/demo.md
case "${FAKE_MODE:-}" in openspec*) OS=1 SPECFILE=openspec/changes/demo/proposal.md ;; esac
if [ -n "$OS" ]; then # with no implement checks of the profile's own, so the preset's apply
  jq '.preset = "openspec" | del(.paths.spec, .paths.specDoc, .stages)' $T/run/repos/widget.json > $T/widget-os.json && mv $T/widget-os.json $T/run/repos/widget.json
fi
export PIPELINE_HOME=$T/run
printf 'node_modules/\n.claude/settings.local.json\n' > .gitignore
if [ "${FAKE_MODE:-}" = noignore ]; then echo '!.claude/settings.local.json' >> .gitignore; fi
if [ "${FAKE_MODE:-}" = symlink ]; then echo '.claude' >> .gitignore; fi
git remote set-url origin $T/origin.git # never GitHub; missing in ship mode until its first push has failed
echo 'Keep scripts POSIX.' > CLAUDE.md
mkdir -p src && echo 'echo old' > src/old.sh # implement deletes it
git add -A && git commit -qm init && echo "Add add.sh" > $T/brief.md

cp -R $T/run $T/run-noprompt
jq '(.stages[] | select(.id == "spec")).id = "build"' $T/run/templates/smoke.json > $T/run-noprompt/templates/smoke.json
expect 'a template stage with no prompt is refused' refused 'need build.md, build.review.md, which no prompt folder has' using run-noprompt start --slug other --brief $T/brief.md --repo $REPO
expect 'before any workspace exists' test ! -e $FAKE_ROOT/wt-other
claude_untrusted() { PIPELINE_CLAUDE_CONFIG=$T/claude-untrusted.json pipeline "$@"; }
codex_untrusted() { PIPELINE_CODEX_CONFIG=$T/codex-untrusted.toml pipeline "$@"; }
codex_missing() { PIPELINE_CODEX_CONFIG=$T/no-codex.toml pipeline "$@"; }
expect 'a repo Claude Code has not trusted is refused' refused "Claude Code hasn't trusted" claude_untrusted start --slug demo --brief $T/brief.md --repo $REPO
expect 'and so is one only a parent of which Codex trusts' refused "Codex hasn't trusted" codex_untrusted start --slug demo --brief $T/brief.md --repo $REPO
expect 'and a lineup using Codex where it has no config at all' refused 'has never trusted a repo on this machine' codex_missing start --slug demo --brief $T/brief.md --repo $REPO
cp -R $T/run $T/run-badmodel && jq '(.stages[] | select(.id == "tests")).author.model = "gpt-6-nope"' $T/run/templates/smoke.json > $T/run-badmodel/templates/smoke.json
expect "a Codex model that Codex doesn't list is refused" refused "tests's author asks codex for model \"gpt-6-nope\", which \`codex debug models\` doesn't list" using run-badmodel start --slug demo --brief $T/brief.md --repo $REPO
expect 'naming the models it shows, and not a hidden one' grep -qF 'It lists: gpt-6-sol, gpt-6-luna.' $T/refused.log
cp -R $T/run $T/run-badeffort && jq '(.stages[] | select(.id == "tests")).author.effort = "low"' $T/run/templates/smoke.json > $T/run-badeffort/templates/smoke.json
expect "and so is an effort that model doesn't take" refused 'tests'"'"'s author asks codex:gpt-6-sol for effort "low", which it doesn'"'"'t take. It takes: high, max, ultra.' using run-badeffort start --slug demo --brief $T/brief.md --repo $REPO
# A third reviewer at review, on Antigravity.
agy_variant() { cp -R $T/run $T/run-agy-$1 && jq "(.stages[] | select(.id == \"review\")).reviewers += [$2]" $T/run/templates/smoke.json > $T/run-agy-$1/templates/smoke.json; }
agy_variant ok '{ "agent": "agy", "model": "gemini-4-neon", "effort": "xhigh" }'
agy_variant badmodel '{ "agent": "agy", "model": "gemini-4-nope" }'
agy_variant badeffort '{ "agent": "agy", "model": "gemini-4-neon", "effort": "max" }'
agy_variant noeffort '{ "agent": "agy", "model": "claude-sonnet-4-6", "effort": "low" }'
agy_untrusted() { PIPELINE_AGY_CONFIG=$T/agy-untrusted.json using run-agy-ok "$@"; }
agy_missing() { PIPELINE_AGY_CONFIG=$T/no-agy.json using run-agy-ok "$@"; }
agy_logged_out() { FAKE_AGY_MODELS=$T/no-agy-models.txt using run-agy-ok "$@"; }
expect 'a lineup using Antigravity is refused where only a parent of the repo is trusted' refused "Antigravity hasn't trusted" agy_untrusted start --slug demo --brief $T/brief.md --repo $REPO
expect 'and where it has no settings file at all' refused 'has never trusted a repo on this machine' agy_missing start --slug demo --brief $T/brief.md --repo $REPO
expect "and with a model agy doesn't list" refused "review's reviewer asks agy for model \"gemini-4-nope\", which \`agy models\` doesn't list. It lists: gemini-4-neon, claude-sonnet-4-6." using run-agy-badmodel start --slug demo --brief $T/brief.md --repo $REPO
expect "or an effort that model doesn't take, read from the ids' suffixes" refused "review's reviewer asks agy:gemini-4-neon for effort \"max\", which it doesn't take. It takes: low, xhigh." using run-agy-badeffort start --slug demo --brief $T/brief.md --repo $REPO
expect 'or any effort on a model listed without one' refused 'It takes: none.' using run-agy-noeffort start --slug demo --brief $T/brief.md --repo $REPO
expect "and where agy can't list its models, as when logged out, rather than only warning" refused 'Run `agy login`, then try again.' agy_logged_out start --slug demo --brief $T/brief.md --repo $REPO
expect 'a malformed --branch is refused' refused "isn't a valid git branch name" pipeline start --slug demo --brief $T/brief.md --repo $REPO --branch 'feat/..demo'
expect 'and so is a slug whose branch gh would read as a PR number' refused 'would take a branch called 142 for pull request 142' pipeline start --slug 142 --brief $T/brief.md --repo $REPO
expect 'or a --branch it would' refused 'would take a branch called #142 for pull request 142' pipeline start --slug demo --brief $T/brief.md --repo $REPO --branch '#142'
agent_missing() { FAKE_AGENT_MISSING=codex pipeline "$@"; }
expect "a lineup agent whose program is only Paradev's wrapper is refused" refused "The lineup uses codex, whose program \`wrapped-cli\` isn't on your PATH" agent_missing start --slug demo --brief $T/brief.md --repo $REPO
cp -R $T/run $T/run-noagent && jq '(.stages[] | select(.id == "review")).reviewers += [{ "agent": "nope" }]' $T/run/templates/smoke.json > $T/run-noagent/templates/smoke.json
expect "and so is one Paradev doesn't have" refused "The lineup uses agent \"nope\", which Paradev doesn't have." using run-noagent start --slug demo --brief $T/brief.md --repo $REPO
if [ "${FAKE_MODE:-}" = ship ]; then
  gh_logged_out() { FAKE_GH_LOGGED_OUT=1 pipeline "$@"; }
  expect 'a template that opens a PR is refused where gh is logged out' refused "\`gh repo view\` failed in $REPO: You are not logged into any GitHub hosts." gh_logged_out start --slug demo --brief $T/brief.md --repo $REPO
fi
if [ "${FAKE_MODE:-}" != ship ]; then # ship's origin doesn't exist until its first push has failed
  git init -q --bare -b main $T/origin.git && git push -q origin main
  git commit -q --allow-empty -m unpushed
  no_catalog() { FAKE_CODEX_MODELS=$T/no-catalog.json pipeline "$@"; }
  expect 'a base branch with unpushed commits is refused' refused "main has 1 commit(s) that aren't on origin/main" no_catalog start --slug demo --brief $T/brief.md --repo $REPO
  expect "after only a warning, where Codex couldn't list its models" grep -qF "\`codex debug models\` failed, so the lineup's codex models and efforts aren't checked: " $T/refused.log
  expect 'a lineup Antigravity trusts, by a path that resolves to the repo, with a model and effort it lists, passes those checks' refused "main has 1 commit(s) that aren't on origin/main" using run-agy-ok start --slug demo --brief $T/brief.md --repo $REPO
  git clone -q $T/origin.git $T/elsewhere
  if [ -n "$OS" ]; then # a living spec that only origin has, until start fast-forwards main
    mkdir -p $T/elsewhere/openspec/specs/x
    printf '# x\n\n## Requirements\n\n### Requirement: X\nX SHALL exist.\n\n#### Scenario: X\n- **WHEN** asked\n- **THEN** it exists\n' > $T/elsewhere/openspec/specs/x/spec.md && git -C $T/elsewhere add -A
    if [ "${FAKE_MODE:-}" = openspec ]; then # and this run's proposal, merged ahead of its code
      mkdir -p $T/elsewhere/openspec/changes/demo && echo '# Proposal: demo, merged ahead of its code' > $T/elsewhere/openspec/changes/demo/proposal.md && git -C $T/elsewhere add -A
    fi
  fi
  git -C $T/elsewhere -c user.email=t@t -c user.name=t commit -q --allow-empty -m elsewhere && git -C $T/elsewhere push -q origin main
  expect 'and so is one that has diverged' refused 'main has diverged from origin/main (1 ahead, 1 behind)' pipeline start --slug demo --brief $T/brief.md --repo $REPO
  expect 'saying to rebase it' grep -qF 'Rebase it onto origin/main' $T/refused.log
  git reset -q --hard HEAD~1 # only behind now, which start fast-forwards
  if [ -n "$OS" ]; then
    expect 'a slug naming a living spec that only origin has yet is refused' refused 'origin/main already has openspec/specs/x' pipeline start --slug x --brief $T/brief.md --repo $REPO
    expect "and so is a slug OpenSpec wouldn't take as a change name" refused '--slug must be an OpenSpec change name' pipeline start --slug 9lives --brief $T/brief.md --repo $REPO
    # node shares openspec's folder, so a stub stands in for a missing CLI, failing as /bin/sh would.
    mkdir -p $T/no-openspec && printf '#!/bin/sh\necho "openspec: command not found" >&2\nexit 127\n' > $T/no-openspec/openspec && chmod +x $T/no-openspec/openspec
    no_openspec() { PATH=$T/no-openspec:$PATH pipeline "$@"; }
    expect 'and so is a start with no openspec CLI' refused 'needs the openspec CLI on PATH: openspec: command not found' no_openspec start --slug demo --brief $T/brief.md --repo $REPO
  fi
fi
expect 'no refused start made a workspace, or added the repo to Paradev' test -z "$(ls $FAKE_ROOT | grep '^wt-')" -a ! -e $FAKE_ROOT/projects-created

# Hooks that would fail every driver commit, as a repo's lefthook can. --no-verify alone still runs prepare-commit-msg.
for h in pre-commit prepare-commit-msg commit-msg post-commit; do printf '#!/bin/sh\necho %s >> %s/hooks-ran\nexit 1\n' $h "$T" > .git/hooks/$h && chmod +x .git/hooks/$h; done
# ship names the run's branch, which it pushes and opens the PR from. Every other mode takes the slug's default.
BR=demo BRANCH_ARGS=; if [ "${FAKE_MODE:-}" = ship ]; then BR=feat/demo BRANCH_ARGS="--branch $BR"; fi
pipeline start --slug demo --brief $T/brief.md --repo $REPO $BRANCH_ARGS 2>&1 | tee $T/start.log
ID=$(ls $PIPELINE_HOME/runs)
WT=$FAKE_ROOT/wt-demo R=$PIPELINE_HOME/runs/$ID C=$FAKE_ROOT/contexts.log
BASE0=$(jq -r .baseSha $R/state.json) # steward-rebase moves it
paused_at() { jq -e --arg s "$1" '.current == $s and .status == "paused"' $R/state.json > /dev/null; }
# No pipe into grep -q: it quits at its first match, and pipefail then fails the pipe if awk was still writing.
visit_has() { grep -qF -- "$2" <(awk -v h="===== $1" '$0 == h { f = 1; next } /^===== / { f = 0 } f' "$C"); }
# Like visit_has, but only within one "## " section of that visit's context.
section_has() { grep -qF -- "$3" <(awk -v h="===== $1" -v s="## $2" '$0 == h { f = 1; next } /^===== / { f = 0 } f && /^## / { in_s = ($0 == s); next } f && in_s' "$C"); }
lacks() { ! "$@"; }
# Each agent a stage launched, in order: launches <stage>
launches() { jq -r --arg s "$1" 'select(.stage == $s) | .msg | select(startswith("launched ")) | ltrimstr("launched ")' $R/log.jsonl; }
finish() { echo "$fails failed"; [ "$fails" = 0 ]; exit 0; }
DRAFT='echo $(($1 + $2))'

expect "start warned that spec's reviewer runs its author's model" grep -q "spec's reviewer claude runs the same model" $T/start.log
expect "and that review's codex reviewer runs implement's, whose work it reviews" grep -q "review's reviewer codex runs the same model" $T/start.log
expect 'start added the repo to Paradev, which had no project for it' test "$(cat $FAKE_ROOT/projects-created)" = "$(cd $REPO && pwd -P)"
if [ "${FAKE_MODE:-}" != ship ]; then
  expect 'start fast-forwarded main, which was only behind origin' grep -qF 'Fast-forwarded main to origin/main (1 commit(s))' $T/start.log
  expect 'in its checkout, so the run forked from origin/main' test "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" -a "$(jq -r .baseSha $R/state.json)" = "$(git rev-parse origin/main)"
fi

expect 'the paused driver removed its pid file' test ! -e $R/driver.pid
sh -c 'while :; do sleep 1; done; : src/cli.ts' & LIVE=$! # stands in for a live driver, which its command line names
echo $LIVE > $R/driver.pid
expect 'resume refuses while another driver holds the run' refused "pid $LIVE" pipeline resume $ID
expect "and leaves that driver's pid file alone" test "$(cat $R/driver.pid)" = $LIVE
kill $LIVE; rm $R/driver.pid

if [ "${FAKE_MODE:-}" = faults ]; then
  expect 'a failing setup paused the run before any stage ran' jq -e '.status == "paused" and .setupDone == false and (.pause.message | startswith("Setup"))' $R/state.json
  expect 'and notified the human' grep -qx 'demo: needs you' $FAKE_ROOT/notify.log
  # The lineup can change until setup succeeds, so a resume checks it as start does.
  expect 'resuming it is refused where the lineup has an agent the repo has not trusted' refused "Codex hasn't trusted" codex_untrusted resume $ID
  jq 'del(.models[0])' $FAKE_CODEX_MODELS > $T/codex-fewer.json
  fewer_models() { FAKE_CODEX_MODELS=$T/codex-fewer.json pipeline "$@"; }
  expect "or asks for a model its agent doesn't list" refused "tests's author asks codex for model \"gpt-6-sol\", which \`codex debug models\` doesn't list" fewer_models resume $ID
  # Fixed while the run waits. It must apply, since no stage has run under the old profile.
  jq '.commands.checks += ["test -d node_modules"]' $T/run/repos/widget.json > $T/widget.json && mv $T/widget.json $T/run/repos/widget.json
  pipeline resume $ID > $T/resume-setup.log 2>&1 || true # spec's reviewer kills this driver
  expect 'resuming the failed setup re-froze the fixed profile' jq -e '.commands.checks[-1] == "test -d node_modules"' $R/config.json
  expect 'the killed driver left the run mid-review' jq -e '.status == "running" and has("authorCommit")' $R/state.json
  LEFT=$(jq -r '.activeTerminals | join(" ")' $R/state.json)
  expect "the killed driver's pid file is left behind, for the next resume to take over" test -e $R/driver.pid
  expect 'and so are its deny rules, recorded in the run for the resume to take back' jq -e '.claudeDeny.added | length == 5' $R/state.json
  expect 'status says no driver is running it' grep -q 'no driver is running it' <(pipeline status $ID)
  pipeline resume $ID 2>&1 | tee $T/resume-kill.log
  expect "the next resume went back to spec's reviewer, not its author, who had finished" \
    test "$(launches spec | paste -sd '|' -)" = 'author claude|author claude|reviewer claude|reviewer claude|author claude'
  expect "and reset the dead reviewer's edit first" test ! -e $FAKE_ROOT/found-spec-author-0-3.interrupted
  expect 'saying why' grep -q "reset to the author's commit" $R/log.jsonl
  expect 'and closed the terminal the dead driver left open' test -n "$LEFT" -a -e "$FAKE_ROOT/closed-$LEFT"
  expect "spec's author ran again only for what the reviewer then asked" section_has 'spec-author-0 #3' 'Address this first' 'Round 1: AC-1 must cover negative numbers.'
  expect "an author who blocked mid-revision paused the run at spec" jq -e '.current == "spec" and .status == "paused" and (.pause.message | contains("Should negatives wrap or error?"))' $R/state.json
  pipeline resume $ID 2>&1 | tee -a $T/resume-kill.log
  expect "the resumed author still had the revision round's demand" section_has 'spec-author-0 #4' 'Address this first' 'Round 1: AC-1 must cover negative numbers.'
  expect 'alongside why it stopped' section_has 'spec-author-0 #4' 'Address this first' 'Should negatives wrap or error?'
fi
if [ "${FAKE_MODE:-}" = reviewfail ]; then
  expect "a quota error in spec's reviewer paused the run at spec" jq -e '.current == "spec" and .status == "paused" and (.pause.message | startswith("Reviewer(s) failed") and contains("not retried"))' $R/state.json
  pipeline resume $ID > $T/resume-quota.log 2>&1
  expect "the resume launched the reviewer again, and not spec's author, who had finished" test "$(launches spec | paste -sd '|' -)" = 'author claude|reviewer claude|reviewer claude'
  pipeline resume $ID --note 'cover overflow' >> $T/resume-quota.log 2>&1
  expect 'but a resume with a note gave the author a turn first, to take it in' test "$(launches spec | paste -sd '|' -)" = 'author claude|reviewer claude|reviewer claude|author claude|reviewer claude'
fi
if [ "${FAKE_MODE:-}" = noverdict ]; then
  expect "billing, 401 and quota words on the idle author's screen were retried, not fatal" jq -e '.current == "spec" and .status == "paused" and (.pause.message | startswith("spec failed 3 attempts"))' $R/state.json
  expect 'so nothing was escalated as an account problem' lacks grep -q 'not retried' $R/log.jsonl
  expect "an invalid verdict it never rewrote failed the first attempt once it went idle, and the next was told what was wrong" section_has 'spec-author-0 #2' 'Address this first' 'wrote an invalid verdict twice: "verdict" must be'
  authors() { cat $FAKE_ROOT/count-spec-author-0; }
  FAKE_NO_WAIT= FAKE_WAIT_FAILS=1 pipeline resume $ID > $T/resume-lost.log 2>&1
  expect 'losing contact with an author paused the run' jq -e '.status == "paused" and (.pause.message | contains("paradev agents wait keeps failing"))' $R/state.json
  expect 'rather than launching another beside it' test "$(authors)" = 4
  FAKE_CLOSE_FAILS=1 pipeline resume $ID >> $T/resume-lost.log 2>&1
  expect "so did an idle author whose terminal wouldn't close" jq -e '.status == "paused" and (.pause.message | contains("terminal wouldn'"'"'t close")) and (.activeTerminals | length == 1)' $R/state.json
  close_fails() { FAKE_CLOSE_FAILS=1 pipeline "$@"; }
  expect "and a resume is refused while it still won't" refused 'may still be working in terminal' close_fails resume $ID
  expect 'with no second author launched either time' test "$(authors)" = 5
  finish
fi
if [ "${FAKE_MODE:-}" = interactive-silent ]; then
  expect 'a human who never answered grill paused the run there' jq -e '.current == "grill" and .status == "paused" and (.pause.message | contains("waited for input for 3s with no answer"))' $R/state.json
  expect 'after a wait that failed early was tried again' test "$(grep -c 'agents wait failed while claude waits for you; trying again' $R/log.jsonl)" = 1
  expect 'rather than relaunching it, which would start the talk over' test "$(cat $FAKE_ROOT/count-grill-author-0)" = 1
  finish
fi
if [ "${FAKE_MODE:-}" = specrevise-forever ]; then
  expect "a reviewer who never accepts paused the run at spec" paused_at spec
  expect 'after the fourth review round' jq -e '.pause.message | startswith("spec went 4 review rounds")' $R/state.json
  finish
fi
expect 'the run paused for approval at approve-spec' paused_at approve-spec
if [ "${FAKE_MODE:-}" != noignore ]; then
  expect "with the settings file holding only the repo's own rules" jq -e '.permissions.deny == ["WebFetch"] and .env.KEEP == "1"' $WT/.claude/settings.local.json
fi
expect "on its own branch, though spec's reviewer switched to another" test "$(git -C $WT branch --show-current)" = $BR
expect 'naming the stage it goes on to' jq -e '.pause.kind == "approval" and (.pause.message | contains("go on to tests"))' $R/state.json
pipeline status $ID > $T/status.log
expect 'status marks the paused stage, after spec, done, and before tests, to come' test "$(grep -B1 -A1 -x '  ⏸ approve-spec' $T/status.log)" = $'  ✓ spec\n  ⏸ approve-spec\n  · tests'
expect 'resume without --approve is refused' refused 'Pass --approve' pipeline resume $ID
expect 'a --goto to a stage the template lacks is refused' refused "--goto must be one of $(jq -r '[.stages[].id] | join(", ")' $T/run/templates/smoke.json)" pipeline resume $ID --goto nowhere
expect "resume refuses a lineup agent whose program has gone since start" refused "The lineup uses codex, whose program \`wrapped-cli\` isn't on your PATH" agent_missing resume $ID --approve
expect 'leaving the run paused for approval' paused_at approve-spec
jq '.driverCommit = "0000000000000000000000000000000000000000"' $R/state.json > $T/state.json && mv $T/state.json $R/state.json
# The run's prompts are frozen, so this marker must reach every later launch, where the shipped copy would lack it.
echo '<!-- frozen after start -->' >> $R/prompts/_contract.md
# The human edits the spec while the run waits, without committing. The next stage must neither undo it nor answer for it.
echo 'AC-2 (the human): reject negative input' >> $WT/$SPECFILE
if [ "${FAKE_MODE:-}" = symlink ]; then # from here on the settings file is the link, not its folder
  rm $WT/.claude && mkdir $WT/.claude && ln -s $T/shared-claude/settings.local.json $WT/.claude/settings.local.json
fi
if [ "${FAKE_MODE:-}" = steward-steer ]; then
  # In the background, as if in another terminal, until the human steers the run while it watches the PR.
  pipeline resume $ID --approve --note 'keep it POSIX' > $T/resume.log 2>&1 &
  DRIVER=$!
  for _ in $(seq 600); do grep -qF "\"msg\":\"watching the PR for $BR\"" $R/log.jsonl && break; sleep 0.1; done
else
  # interrupt mode's Ctrl-C ends this driver with exit 130.
  pipeline resume $ID --approve --note 'keep it POSIX' 2>&1 | tee $T/resume.log || [ "${FAKE_MODE:-}" = interrupt ]
fi
expect 'resume warned that the driver has moved since the run started' grep -q 'superpipe has moved from 00000000' $T/resume.log

case "${FAKE_MODE:-}" in
  steward-steer)
    PID=$(cat $R/driver.pid)
    pipeline status $ID > $T/status.log
    expect 'status shows the background driver watching at steward' grep -qF "running at steward, driven by pid $PID" $T/status.log
    expect 'marking steward as the running stage' grep -qx '  ▶ steward' $T/status.log
    expect 'and the stages before it done' test "$(grep -c '^  ✓ ' $T/status.log)" = 6
    IV=$(( $(cat $FAKE_ROOT/count-implement-author-0) + 1 ))
    expect 'steer refuses a stage the template lacks' refused '--to must be one of' pipeline steer $ID --to nowhere
    expect 'leaving the driver running' test "$(cat $R/driver.pid)" = $PID -a -n "$(ps -p $PID -o pid=)"
    pipeline steer $ID --to implement --note 'mark add.sh as steered' 2>&1 | tee $T/steer.log
    CODE=0; wait $DRIVER || CODE=$?
    expect 'steer stopped the watching driver' grep -qx "Stopped the driver (pid $PID)." $T/steer.log
    expect 'as Ctrl-C would, which exits 130 with how to resume' test $CODE = 130 -a -n "$(grep 'Interrupted. Resume with' $T/resume.log)"
    expect "and sent the run back to implement, whose author had the human's note first" section_has "implement-author-0 #$IV" 'Address this first' 'The human sent the run here: mark add.sh as steered'
    expect 'the steered change reached the PR, which merged' grep -qx '# steered' <(git -C $T/origin.git show $BR:src/add.sh)
    # As after a reboot: the pid file names some other program by now. perl, as a shell's background job would ignore SIGINT.
    perl -e '$SIG{INT} = "DEFAULT"; sleep 60' & OTHER=$!
    echo $OTHER > $R/driver.pid
    expect "steer took no other program for the run's driver" refused 'already done' pipeline steer $ID --to implement
    expect 'and left it running' kill -0 $OTHER
    kill $OTHER; rm -f $R/driver.pid
    expect 'ending the run' grep -q '"msg":"PR merged: https://example.test/pr/1"' $R/log.jsonl ;;
  steward)
    expect "the steward's first visit waited for the test job, still running at lint's failure, and was told it failed, with its link" section_has 'steward-author-0 #1' 'Address this first' '- CI / test (ubuntu): https://example.test/runs/1'
    expect 'and that the lint status failed' section_has 'steward-author-0 #1' 'Address this first' '- lint: https://example.test/lint'
    expect 'but not about the cancelled docs job' lacks visit_has 'steward-author-0 #1' 'example.test/docs'
    expect "its revert reached implement" section_has 'implement-author-0 #4' 'Why the run came back through here' 'CI runs add.sh under dash.'
    expect 'back at steward, the driver watched again, and the next visit answered a fresh failure' section_has 'steward-author-0 #2' 'Address this first' 'CI failed on the PR'
    expect "CI failing on the same head after that visit changed nothing paused the run" paused_at steward
    expect 'naming the failed checks' jq -e '.pause.message | contains("CI still fails on") and contains("- lint: https://example.test/lint")' $R/state.json
    expect 'after two visits' test "$(cat $FAKE_ROOT/count-steward-author-0)" = 2
    pipeline resume $ID 2>&1 | tee -a $T/resume.log
    expect 'the resume gave the steward one more visit on that head' visit_has 'steward-author-0 #3' 'CI failed on the PR'
    expect 'and the driver pushed its fix to the PR' test "$(git -C $T/origin.git rev-parse refs/heads/$BR)" = "$(git -C $WT rev-parse HEAD)" -a -n "$(git -C $WT log -1 --format=%s | grep '^fix: steward')"
    expect 'GitHub reporting the old head for a moment, then pending CI, then a pass beside the failed run it replaced, started no more visits' test "$(cat $FAKE_ROOT/count-steward-author-0)" = 3
    expect 'the merged PR ended the run' grep -q '"msg":"PR merged: https://example.test/pr/1"' $R/log.jsonl ;;
  steward-comments)
    expect "the steward's first visit came while the test job still ran, with the new comments on the PR" section_has 'steward-author-0 #1' 'Address this first' 'New comments on PR #1.'
    expect 'and not about CI' lacks visit_has 'steward-author-0 #1' 'CI failed'
    expect 'quoting a review, with its state' section_has 'steward-author-0 #1' 'Address this first' '- Review by bob (changes requested): https://example.test/pr/1#pullrequestreview-3'
    expect 'line by line' section_has 'steward-author-0 #1' 'Address this first' "  > Say what -1 + 1 gives."
    expect 'and an inline comment, with its place and thread' section_has 'steward-author-0 #1' 'Address this first' '- alice on `src/add.sh:1`, in thread 101: https://example.test/pr/1#discussion_r101'
    expect 'but no review without a body' lacks visit_has 'steward-author-0 #1' 'pullrequestreview-2'
    expect "and nothing the person gh runs as wrote" lacks visit_has 'steward-author-0 #1' 'Over to the steward.'
    expect 'except what they started with /superpipe, here an inline comment' section_has 'steward-author-0 #1' 'Address this first' '  > /superpipe Say in a comment what the script prints.'
    expect 'and a bot' section_has 'steward-author-0 #1' 'Address this first' '- coverage[bot]: https://example.test/pr/1#issuecomment-5'
    expect 'but nothing, on any visit, from someone with no role on the repo' lacks grep -qF 'Run my script.' $C
    expect 'and not a comment that only mentions it' lacks visit_has 'steward-author-0 #1' 'Asked /superpipe for a comment line.'
    expect 'it said how to reply in a thread, lifting contract rule 3' section_has 'steward-author-0 #1' 'Address this first' 'pulls/1/comments/<thread>/replies'
    expect 'the next visit was for the reply in that thread, read from the second page, naming the thread by its first comment' section_has 'steward-author-0 #2' 'Address this first' '- alice on `src/add.sh:1`, in thread 101: https://example.test/pr/1#discussion_r102'
    expect 'without the comments the first visit had' lacks visit_has 'steward-author-0 #2' 'Quote $1 and $2.'
    expect "or the steward's own reply" lacks visit_has 'steward-author-0 #2' 'Quoted them.'
    expect "CI failing on the head that visit left unchanged still got a visit, as the visit answered only comments" section_has 'steward-author-0 #3' 'Address this first' "CI failed on the PR's head"
    expect 'along with the comment that came with it' section_has 'steward-author-0 #3' 'Address this first' '  > Any update on the negatives?'
    expect 'three visits in all' test "$(cat $FAKE_ROOT/count-steward-author-0)" = 3
    expect 'after the first look, the comment lists were re-read with since' grep -qF -- '--slurp -f since=' $T/gh-calls
    expect 'the merged PR ended the run' grep -q '"msg":"PR merged: https://example.test/pr/1"' $R/log.jsonl ;;
  steward-rebase)
    B1=$(git -C $T/origin.git rev-parse main~3) B2=$(git -C $T/origin.git rev-parse main~2) B3=$(git -C $T/origin.git rev-parse main~1) B4=$(git -C $T/origin.git rev-parse main)
    F1=$(jq -r '.heads[2]' $T/gh-views.json) F2=$(jq -r '.heads[3]' $T/gh-views.json)
    expect 'main moving under the PR rebased the branch onto it' grep -qF "\"msg\":\"main moved to ${B1:0:8}: rebased demo onto it\"" $R/log.jsonl
    expect 'then ran the green gate, with {base} now the new main' grep -qF "\"msg\":\"gate: git merge-base --is-ancestor $B1 HEAD\"" $R/log.jsonl
    expect "and pushed it over ship's head, which GitHub went on reporting for a moment" git -C $WT merge-base --is-ancestor $B1 "$(jq -r '.heads[1]' $T/gh-views.json)"
    expect 'a move the rebased branch fails the gate on got a steward visit' section_has 'steward-author-0 #1' 'Address this first' "main moved to ${B2:0:8}, so the driver rebased demo onto it, and the green gate now fails"
    expect 'saying how to see what landed' section_has 'steward-author-0 #1' 'Address this first' "git log -p $B1..$B2"
    expect "and quoting the gate's failure" section_has 'steward-author-0 #1' 'Address this first' 'grep -q fixed src/add.sh; }` and it failed'
    expect 'its fix reached the PR, on the rebased branch' git -C $WT merge-base --is-ancestor $B2 $F1
    expect 'which never reached the PR without the fix' lacks jq -e --arg r "$(git -C $WT rev-parse $F1^)" '.heads | index($r)' $T/gh-views.json
    expect 'a move that conflicts gave the steward a turn at the stop' section_has 'steward-author-0 #2' 'Address this first' "main moved to ${B3:0:8}, and the driver is rebasing demo onto it. Replaying"
    expect 'naming the commit being replayed and the conflicted file' section_has 'steward-author-0 #2' 'Address this first' '("chore: ship-author-0 visit 1") conflicts in `CHANGELOG.md`'
    expect 'and how to see what landed' section_has 'steward-author-0 #2' 'Address this first' "git log -p $B2..$B3"
    expect 'with only that file writable' section_has 'steward-author-0 #2' 'Paths' 'You may modify only the files with conflicts: `CHANGELOG.md`'
    expect "and not the stage's own paths" lacks section_has 'steward-author-0 #2' 'Paths' 'Never modify'
    expect "the turn's edit outside it was undone, costing an attempt" section_has 'steward-author-0 #3' 'Address this first' 'Your edits to `src/add.sh`, `venv/'
    expect 'as were the thousands of files it made' section_has 'steward-author-0 #3' 'Address this first' '.py` and 3991 more were undone'
    expect 'on the next turn' visit_has 'steward-author-0 #3' 'Attempt: 2 of 3'
    expect 'which still had the stop to resolve' section_has 'steward-author-0 #3' 'Address this first' 'conflicts in `CHANGELOG.md`'
    expect 'a turn that left the markers, and staged them, cost another' section_has 'steward-author-0 #4' 'Address this first' 'Conflict markers remain in `CHANGELOG.md`'
    expect 'with that file still the one to resolve, though git no longer lists it as conflicted' section_has 'steward-author-0 #4' 'Paths' 'You may modify only the files with conflicts: `CHANGELOG.md`'
    expect 'leaving the last turn of the budget' visit_has 'steward-author-0 #4' 'Attempt: 3 of 3'
    expect "the rebase's next stop, at the steward's own commit, got a turn of its own" section_has 'steward-author-0 #5' 'Address this first' '("fix: steward-author-0 visit 1") conflicts in `src/notes.md`'
    expect "without the last stop's reasons" lacks section_has 'steward-author-0 #5' 'Address this first' 'Conflict markers remain'
    expect 'the driver continued the rebase, with no editor, then ran the gate' grep -qF "\"msg\":\"main moved to ${B3:0:8}: rebased demo onto it, resolving its conflicts\"" $R/log.jsonl
    expect 'and pushed the resolution' git -C $T/origin.git merge-base --is-ancestor $B3 $F2
    expect 'which kept both sides' test "$(git -C $T/origin.git show $F2:CHANGELOG.md | paste -sd '|' -)" = '- something else|- add.sh' -a "$(git -C $T/origin.git show $F2:src/notes.md | paste -sd '|' -)" = 'main notes|fixed for the new main'
    expect 'and no edit from outside the conflicts' lacks grep -q 'outside the conflict' <(git -C $T/origin.git show $F2:src/add.sh)
    expect 'a turn that blocked on the next conflict paused the run at steward' paused_at steward
    expect 'saying why' jq -e '.pause.message | contains("is blocked resolving the conflicts in `CHANGELOG.md`: Which changelog wins is a product call.")' $R/state.json
    expect "the abandoned rebase left the branch at the PR's head, clean, with no rebase in progress" \
      test "$(git -C $WT rev-parse HEAD)" = "$F2" -a -z "$(git -C $WT status --porcelain)" -a ! -e "$(git -C $WT rev-parse --absolute-git-dir)/rebase-merge"
    expect "the driver's git started no repack, whose deletes would race its rebase" test -z "$(find $REPO/.git/objects/pack -name '*.pack')"
    # The human tries a rebase of their own, and leaves it stopped on the conflict.
    git -C $WT -c core.hooksPath=/dev/null rebase -q origin/main > /dev/null 2>&1 || true
    pipeline resume $ID 2>&1 | tee -a $T/resume.log || true # the driver dies during a conflict turn
    expect "the resume aborted the human's rebase" grep -q '"msg":"aborted the rebase left in progress"' $R/log.jsonl
    expect "then rebased again, and the driver died during that rebase's conflict turn, leaving it stopped" \
      test -e "$(git -C $WT rev-parse --absolute-git-dir)/rebase-merge" -a "$(jq -r '.watch.rebasing.onto' $R/state.json)" = "$B4"
    pipeline resume $ID 2>&1 | tee -a $T/resume.log
    expect "the next resume abandoned that rebase, and the watch started another" section_has 'steward-author-0 #8' 'Address this first' "main moved to ${B4:0:8}, and the driver is rebasing demo onto it. Replaying"
    expect 'whose turn had a fresh budget' visit_has 'steward-author-0 #8' 'Attempt: 1 of 3'
    expect "and wasn't told its work was kept, since the abandoned rebase took it" lacks visit_has 'steward-author-0 #8' 'The driver was interrupted'
    expect 'a turn that aborted that rebase itself paused the run' jq -e '.status == "paused" and (.pause.message | contains("ran git'"'"'s rebase or commit commands itself"))' $R/state.json
    expect "with the branch back at the PR's head, clean" test "$(git -C $WT rev-parse HEAD)" = "$F2" -a -z "$(git -C $WT status --porcelain)"
    # The human rebases by hand, keeping ship's changelog line. Meanwhile someone else pushes to the PR.
    git -C $WT -c core.hooksPath=/dev/null rebase -q -X theirs origin/main
    X=$(git -C $T/origin.git -c user.email=t@t -c user.name=t commit-tree -p $F2 -m 'someone else' "$F2^{tree}")
    git -C $T/origin.git update-ref refs/heads/$BR $X
    pipeline resume $ID 2>&1 | tee -a $T/resume.log
    expect "the driver's push, leased on the head it rebased from, refused to replace someone else's" jq -e '.status == "paused" and (.pause.message | startswith("Pushing failed") and contains("stale info"))' $R/state.json
    expect 'whose push is still on the PR' test "$(git -C $T/origin.git rev-parse refs/heads/$BR)" = $X
    git -C $T/origin.git update-ref refs/heads/$BR $F2 # they take it back
    pipeline resume $ID 2>&1 | tee -a $T/resume.log
    expect "the next resume pushed the human's rebase in place of the head the driver rebased from" test "$(git -C $T/origin.git rev-parse refs/heads/$BR)" = "$(git -C $WT rev-parse HEAD)"
    expect 'and took the new main as the base without rebasing again' grep -qF "\"msg\":\"demo already has main at ${B4:0:8}\"" $R/log.jsonl
    expect 'so the driver finished three rebases in all' test "$(grep -c 'rebased demo onto it' $R/log.jsonl)" = 3
    expect 'with eight steward turns' test "$(cat $FAKE_ROOT/count-steward-author-0)" = 8
    expect 'the merged PR ended the run' grep -q '"msg":"PR merged: https://example.test/pr/1"' $R/log.jsonl ;;
  steward-unmarked)
    M1=$(git -C $T/origin.git rev-parse main~1) M2=$(git -C $T/origin.git rev-parse main) F1=$(jq -r '.heads[1]' $T/gh-views.json)
    expect "a conflict turn that sent the run back to ship gave ship a turn, with the reason" section_has 'ship-author-0 #2' 'Why the run came back through here' "The changelog is ship's to merge."
    expect 'which found the rebase abandoned, and the branch checked out' test "$(cat $FAKE_ROOT/ship-2-found)" = 'rebasing=false branch=demo'
    expect 'back at steward, the watch rebased again, and the next turn resolved the conflict' section_has 'steward-author-0 #2' 'Address this first' '("chore: ship-author-0 visit 1") conflicts in `CHANGELOG.md`'
    expect 'which the driver pushed' git -C $T/origin.git merge-base --is-ancestor $M1 $F1
    expect "a conflict git couldn't mark, at the rebase's first stop, paused the run" jq -e '.status == "paused" and (.pause.message | contains("stopped on conflicts git couldn'"'"'t mark, in `src/old.sh`"))' $R/state.json
    expect 'with no turn for it' test "$(cat $FAKE_ROOT/count-steward-author-0)" = 2
    expect "and the branch back at the PR's head, clean, with no rebase in progress" \
      test "$(git -C $WT rev-parse HEAD)" = "$F1" -a -z "$(git -C $WT status --porcelain)" -a ! -e "$(git -C $WT rev-parse --absolute-git-dir)/rebase-merge"
    # The human rebases by hand, keeping implement's deletion.
    git -C $WT -c core.hooksPath=/dev/null rebase -q origin/main > /dev/null 2>&1 || true
    git -C $WT rm -q src/old.sh && GIT_EDITOR=true git -C $WT -c core.hooksPath=/dev/null rebase --continue > /dev/null
    pipeline resume $ID 2>&1 | tee -a $T/resume.log
    M3=$(git -C $T/origin.git rev-parse main) F2=$(jq -r '.heads[2]' $T/gh-views.json)
    expect "main moved again before the run saw the human's rebase, and the driver replayed only the run's commits, not main's" section_has 'steward-author-0 #3' 'Address this first' 'conflicts in `tests/add.test.sh`'
    expect 'counting what landed from the base the human rebased onto' section_has 'steward-author-0 #3' 'Address this first' "git log -p $M2..$M3"
    expect "and the next stop, which git couldn't mark, paused the run" jq -e '.status == "paused" and (.pause.message | contains("stopped on conflicts git couldn'"'"'t mark, in `src/old.sh`"))' $R/state.json
    expect 'with no turn for it either' test "$(cat $FAKE_ROOT/count-steward-author-0)" = 3
    expect "and the branch back at the PR's head, clean, with no rebase in progress" \
      test "$(git -C $WT rev-parse HEAD)" = "$F2" -a -z "$(git -C $WT status --porcelain)" -a ! -e "$(git -C $WT rev-parse --absolute-git-dir)/rebase-merge"
    git -C $WT -c core.hooksPath=/dev/null rebase -q -X theirs origin/main > /dev/null 2>&1 || true
    git -C $WT rm -q src/old.sh && GIT_EDITOR=true git -C $WT -c core.hooksPath=/dev/null rebase --continue > /dev/null
    pipeline resume $ID 2>&1 | tee -a $T/resume.log
    expect "the driver pushed that rebase too, and took its base" grep -qF "\"msg\":\"demo already has main at ${M3:0:8}\"" $R/log.jsonl
    expect 'the merged PR ended the run' grep -q '"msg":"PR merged: https://example.test/pr/1"' $R/log.jsonl ;;
  steward-idle)
    expect "someone else's push to the PR paused the run at steward" paused_at steward
    expect 'saying so' jq -e '.pause.message | contains("someone else pushed")' $R/state.json
    pipeline resume $ID 2>&1 | tee -a $T/resume.log
    expect "a warning from gh on every read did no harm, a failed read of the PR's comments was retried, and a PR that passes CI and never merges paused the run once the watch ran out" jq -e '.current == "steward" and .status == "paused" and (.pause.message | startswith("Watched the PR for 0.00002 day(s)"))' $R/state.json
    expect 'with no steward visit for CI that passed' test ! -e $FAKE_ROOT/count-steward-author-0
    READS=$(jq .reads $T/gh-views.json)
    pipeline resume $ID 2>&1 | tee -a $T/resume.log
    expect 'resuming started a fresh watch, which read the PR again before running out' test "$(jq .reads $T/gh-views.json)" -gt $READS
    expect 'and paused there' jq -e '.status == "paused" and (.pause.message | startswith("Watched the PR for"))' $R/state.json
    finish ;;
  interactive)
    expect "grill's launch told the human to come and talk" grep -qx 'demo: grill is ready for you' $FAKE_ROOT/notify.log
    expect 'its context lifted contract rule 5' section_has 'grill-author-0 #1' 'The human is at your terminal' "contract rule 5 doesn't apply"
    expect 'nobody nudged it while it waited for the human' lacks grep -q 'verdict-grill-author.json' $FAKE_ROOT/sent.log
    expect 'so it ran once' test "$(cat $FAKE_ROOT/count-grill-author-0)" = 1
    if [ -z "$FAKE_NO_WAIT" ]; then expect 'though a wait for the human failed' grep -q 'agents wait failed while claude waits for you; trying again' $R/log.jsonl; fi
    expect "the brief grill wrote replaced the run's, for spec's author" section_has 'spec-author-0 #1' 'Brief' 'Negative numbers are an error.'
    expect 'and the last stage' section_has 'ship-author-0 #1' 'Brief' 'Negative numbers are an error.'
    expect 'the driver said so' grep -q '"msg":"took the brief grill wrote"' $R/log.jsonl
    expect 'and removed the file it took' test ! -e $WT/.pipeline/run/brief.md ;;
  interrupt)
    expect 'Ctrl-C named the run to resume' grep -qF "Interrupted. Resume with: superpipe resume $ID" $T/resume.log
    expect 'and its exit freed the run' test ! -e $R/driver.pid
    expect 'leaving the run mid-author at implement' jq -e '.status == "running" and .current == "implement" and (has("authorCommit") | not)' $R/state.json
    pipeline resume $ID 2>&1 | tee -a $T/resume.log
    expect "the resume settled the interrupted author's turn" grep -q 'settled the author turn the last driver left open' $R/log.jsonl
    expect "so implement's next author found its draft in place" grep -qF -- "$DRAFT" $FAKE_ROOT/found-implement-author-0-3.add.sh
    expect 'and was told its work is kept' section_has 'implement-author-0 #3' 'Address this first' 'The driver was interrupted' ;;
  cap)
    expect 'the cap paused the run at implement, six stage runs after the approval' paused_at implement
    expect 'saying why' jq -e '.pause.message | startswith("Hit the cap of 6 stage runs")' $R/state.json
    # The human commits a test while the run waits: outside implement's paths, but theirs.
    echo true > $WT/tests/human.test.sh
    git -C $WT add -A && git -C $WT -c core.hooksPath=/dev/null commit -qm 'test: a case the human adds while paused'
    pipeline resume $ID 2>&1 | tee -a $T/resume.log
    expect 'the resume started a fresh count, so the run never hit the cap again' test "$(grep -c 'Hit the cap of 6' $R/log.jsonl)" = 1
    expect "implement's turn kept the test the human committed at the pause" git -C $WT cat-file -e HEAD:tests/human.test.sh
    expect 'without undoing it as out of its paths' lacks grep -q "undid edits outside implement's paths: tests/human.test.sh" $R/log.jsonl ;;
  route)
    pipeline status $ID > $T/status.log
    expect 'tests were told the reviewers disagreed' section_has 'tests-author-0 #3' 'Address this first' 'These reviewers named different stages (tests, implement)'
    expect "their reviewer saw why the author changed nothing, in its summary" visit_has 'tests-reviewer-1 #3' 'left the zero case to implement'
    expect 'implement got the reason aimed at it' section_has 'implement-author-0 #3' 'Why the run came back through here' 'fix add.sh directly'
    expect 'nothing escalated' jq -e '[.history[] | select(.event == "escalate")] == []' $R/state.json
    expect "status leads with the reviewers' words" grep -qF 'from review: Reviewer claude (sends to tests)' $T/status.log
    expect 'an advance with no reason was accepted, and the fill logged' grep -q 'advance had no' $R/log.jsonl ;;
  ship)
    arg_after() { awk -v f="$1" 'p { print; exit } $0 == f { p = 1 }' $T/gh-args; }
    remote_at_head() { test "$(git -C $T/origin.git rev-parse refs/heads/$BR)" = "$(git -C $WT rev-parse HEAD)"; }
    expect 'the failed push paused the run at ship' paused_at ship
    expect 'saying why' jq -e '.pause.message | startswith("Pushing failed")' $R/state.json
    expect 'before ship advanced, or gh ran' test -z "$(jq -r '.history[] | select(.stage == "ship" and .event == "advance") | .ts' $R/state.json)" -a ! -e $T/gh-calls
    expect "ship's author was told the PR is title-only" visit_has 'ship-author-0 #1' 'PR body: none'
    git init -q --bare $T/origin.git
    pipeline resume $ID 2>&1 | tee -a $T/resume.log
    expect "ship's author was told why it ran again" section_has 'ship-author-0 #2' 'Address this first' "couldn't push the branch"
    expect 'the resumed push reached the remote' remote_at_head
    expect 'then the PR was opened, and the run went on to approve-merge' paused_at approve-merge
    expect 'gh got an empty --body' test "$(grep -cx -- '--body' $T/gh-args)" = 1 -a -z "$(arg_after --body)"
    expect 'and no --body-file' lacks grep -qx -- '--body-file' $T/gh-args
    expect "titled with the feature's commit subject, not pr.md's" test "$(arg_after --title)" = 'feat: implement-author-0 visit 2'
    expect 'as a draft, from the run branch into main' test "$(arg_after --base)" = main -a "$(arg_after --head)" = $BR -a -n "$(grep -x -- '--draft' $T/gh-args)"
    pipeline resume $ID --goto ship --note 'add the changelog line' 2>&1 | tee -a $T/resume.log
    expect 'coming back through ship found the PR already open' grep -q '"msg":"PR already open: https://example.test/pr/1"' $R/log.jsonl
    expect 'so gh opened only the one' test "$(grep -c '^pr create' $T/gh-calls)" = 1
    expect "and the push took ship's new commit to it" remote_at_head
    pipeline resume $ID --approve 2>&1 | tee -a $T/resume.log
    expect "tests' malformed subject fell back to its summary" grep -q '"stage":"tests","msg":"no usable commit subject' $R/log.jsonl
    expect "ship's first two visits, which wrote only pr.md, made no commit to need a subject" test "$(grep -c '"stage":"ship","msg":"no usable commit subject' $R/log.jsonl)" = 1 ;;
  faults)
    expect "a verdict left from before the spec author's launch was not taken as its own" grep -q '"stage":"spec","msg":"retry' $R/log.jsonl
    expect 'and the retry was told its draft is still in place' visit_has 'spec-author-0 #2' 'Your previous draft is still in place'
    expect 'a quota error at tests escalated at once, as an account problem' jq -e '.current == "tests" and .status == "paused" and (.pause.message | contains("not retried"))' $R/state.json
    expect 'without a retry' lacks grep -q '"stage":"tests","msg":"retry' $R/log.jsonl
    expect 'keeping the test the dead author wrote' grep -qF 'src/add.sh 2 3' <(git -C $WT show HEAD:tests/add.test.sh)
    pipeline resume $ID 2>&1 | tee -a $T/resume.log
    expect "tests' next author found that test in place" grep -qF 'src/add.sh 2 3' $FAKE_ROOT/found-tests-author-0-2.test.sh
    expect 'and was told why the stage stopped' section_has 'tests-author-0 #2' 'Address this first' 'not retried'
    expect 'a failing driver commit paused the run at implement instead of crashing' paused_at implement
    expect 'saying it was a driver error' jq -e '.pause.message | startswith("Driver error")' $R/state.json
    rm "$(git -C $WT rev-parse --absolute-git-dir)/index.lock" # the human clears the lock, then sends the run back
    pipeline resume $ID --goto tests --note 'add a zero case' 2>&1 | tee -a $T/resume.log
    expect 'the resume first settled the turn the failed commit left open' grep -q 'settled the author turn the last driver left open' $R/log.jsonl
    expect "so tests' author found implement's code in place" grep -qF -- "$DRAFT" $FAKE_ROOT/found-tests-author-0-4.add.sh
    expect 'and no stage undid it' lacks grep -q "undid edits outside tests's paths: src/add.sh" $R/log.jsonl
    # A second run, whose failed setup is fixed along with a template that now starts with another stage.
    cp -R $T/run $T/run-rename
    jq --arg s "[ -e $T/setup2-failed ] || { touch $T/setup2-failed; exit 1; }" '.setup = $s' $T/run/repos/widget.json > $T/run-rename/repos/widget.json
    # origin moves on while main is checked out nowhere, so start can move only its ref.
    git -C $T/elsewhere -c user.email=t@t -c user.name=t commit -q --allow-empty -m elsewhere-again && git -C $T/elsewhere push -q origin main
    git switch -q -c other-work
    using run-rename start --slug renamed --brief $T/brief.md --repo $REPO > $T/rename.log 2>&1
    expect 'the second start found the project the first added' test "$(wc -l < $FAKE_ROOT/projects-created)" -eq 1
    expect 'and fast-forwarded main by its ref alone' test "$(git rev-parse main)" = "$(git rev-parse origin/main)" -a "$(git branch --show-current)" = other-work
    jq '.stages[0].id = "draft"' $T/run/templates/smoke.json > $T/run-rename/templates/smoke.json
    mkdir -p $T/run-rename/prompts && cp $P/prompts/spec.md $T/run-rename/prompts/draft.md && cp $P/prompts/spec.review.md $T/run-rename/prompts/draft.review.md
    ID2=$(ls $T/run-rename/runs | grep '^renamed-')
    using run-rename resume $ID2 >> $T/rename.log 2>&1 || true
    expect 'its resume started the renamed first stage' jq -e '.setupDone and (.history | any(.stage == "draft" and .event == "retry"))' $T/run-rename/runs/$ID2/state.json
    finish ;;
  greentests)
    expect 'a suite that passes before implement paused the run at tests' paused_at tests
    expect 'saying the tests pass with no implementation' jq -e '.pause.message | contains("passes with no implementation")' $R/state.json
    expect "and each failed red gate kept the author's draft for the next try" test -e $FAKE_ROOT/found-tests-author-0-2.test.sh -a -e $FAKE_ROOT/found-tests-author-0-3.test.sh
    pipeline resume $ID --goto implement --note 'implement against these tests' 2>&1 | tee -a $T/resume.log
    expect "a goto forward took the run on to implement, whose author found tests' suite in place" grep -qx 'exit 0' $FAKE_ROOT/found-implement-author-0-1.test.sh
    expect "and was told the human's note, first of all" section_has 'implement-author-0 #1' 'Address this first' 'implement against these tests'
    expect 'but not that it ran before' lacks visit_has 'implement-author-0 #1' 'This stage ran before'
    expect 'or that the run was sent back' lacks visit_has 'implement-author-0 #1' 'sent back to an earlier stage'
    expect 'and the run went on to DONE' jq -e '.status == "done"' $R/state.json
    # As status would have read before review sent the run back through tests, which no mode can stop at.
    jq '.history |= map(select(.stage != "tests" or .event != "advance"))' $R/state.json > $T/state.json && mv $T/state.json $R/state.json
    expect 'status marks a stage the run never advanced through as skipped' grep -qx '  – tests' <(pipeline status $ID)
    finish ;;
  flaky)
    expect 'the flaky test run was absorbed by a re-run' grep -q '"msg":"flaky: ' "$R/log.jsonl"
    expect 'so implement retried only for its scripted cheat' test "$(grep -c '"stage":"implement","msg":"retry:' "$R/log.jsonl")" = 1
    expect 'and both runs kept their own logs' test "$(ls $R/artifacts | grep -c 'implement-a2-r[12]-sh_tests')" = 2 ;;
  hang)
    # Waits a little, as a killed process can linger until it's reaped.
    none_left() { for _ in $(seq 30); do [ -n "$(ps -o pid= -p "$(paste -sd, $T/hung-pids)")" ] || return 0; sleep 0.1; done; return 1; }
    expect 'a suite that never ends was killed at its limit, and failed the red gate each time' paused_at tests
    expect 'saying so' jq -e '.pause.message | startswith("tests failed 3 attempts") and contains("killed it, because it hadn'"'"'t finished")' $R/state.json
    expect 'and the process its shell had started went with it, all three times' test "$(wc -l < $T/hung-pids)" -eq 3
    expect 'leaving none' none_left
    PIPELINE_COMMAND_LIMIT_MS=60000 pipeline resume $ID > $T/resume-hang.log 2>&1 &
    DRIVER=$!
    for _ in $(seq 300); do [ "$(wc -l < $T/hung-pids)" -lt 4 ] || break; sleep 0.1; done
    expect 'a resumed driver was running the suite again' kill -0 "$(tail -n 1 $T/hung-pids)"
    kill -INT "$(cat $R/driver.pid)"; wait $DRIVER || true
    expect 'and a signal to that driver alone stopped the suite too' none_left
    touch $T/unhung
    PIPELINE_COMMAND_LIMIT_MS=60000 pipeline resume $ID > $T/resume-unhung.log 2>&1 || true
    expect "the next resume ran the gate again without paying for a fifth turn of tests' author, and went on to its reviewer" \
      test "$(launches tests | head -n 5 | paste -sd '|' -)" = 'author codex:gpt-6-sol|author codex:gpt-6-sol|author codex:gpt-6-sol|author codex:gpt-6-sol|reviewer glm'
    finish ;;
  rewrites)
    expect 'a check that edits a tracked file fails the green gate, though it passed' paused_at implement
    expect 'naming the file' jq -e '.pause.message | contains("`echo reformatted >> src/add.sh` and it passed, but it edited `src/add.sh`")' $R/state.json
    expect "and the author's retry was told" section_has 'implement-author-0 #3' 'Address this first' "didn't judge the committed code"
    expect 'with the edit undone' test -z "$(git -C $WT status --porcelain)" -a -z "$(grep reformatted $WT/src/add.sh)"
    finish ;;
  specrevise)
    expect 'the spec went three review rounds, then advanced' test "$(grep -c '"stage":"spec","msg":"revise (' $R/log.jsonl)" = 3
    expect "each round revised the author's kept first draft" grep -qF '(v1)' $WT/docs/specs/demo.md
    expect 'through to the fifth visit' grep -q 'revision 5' $WT/docs/specs/demo.md
    expect "and the author was told the round's reason" section_has 'spec-author-0 #2' 'Address this first' 'Round 1: AC-1 contradicts section 3.'
    expect "a retry mid-revision still carried the round's reason" section_has 'spec-author-0 #3' 'Address this first' 'Round 1: AC-1 contradicts section 3.'
    expect 'alongside why it was retried' section_has 'spec-author-0 #3' 'Address this first' 'Your edits to `src/stray.sh`, `venv/'
    expect 'naming only the first ten of the thousands of files undone' section_has 'spec-author-0 #3' 'Address this first' '.py` and 3991 more were undone'
    expect "the driver left the person's unreadable settings alone" grep -q "settings.local.json isn't valid JSON" $R/log.jsonl ;;
  badrevert)
    expect "implement's forward revert got a nudge offering only earlier stages with an author" grep -qF 'must be one of spec, tests for a revert' $R/log.jsonl
    expect 'so its corrected revert went to tests' grep -qF '"msg":"reverted implement → tests"' $R/log.jsonl
    expect 'costing implement no attempt' lacks grep -q '"stage":"implement","msg":"retry:' $R/log.jsonl
    expect 'with no code on the branch yet, the red gate still gated there' test "$(grep -c '"msg":"red gate not enforced' $R/log.jsonl)" = 1
    expect 'implement, entered again before it ever advanced, was told it ran before' visit_has 'implement-author-0 #2' 'This stage ran before' ;;
  authorrevert)
    expect "implement's revert to tests waits for approval, as tests has approveRevert" jq -e '.status == "paused" and .current == "implement" and .pause.pendingRevert.target == "tests"' $R/state.json
    expect "with implement's draft kept on the branch" grep -qF -- "$DRAFT" <(git -C $WT show HEAD:src/add.sh)
    expect "and its edit outside implement's paths undone" grep -qF 'sh src/add.sh 2 3' $WT/tests/add.test.sh
    expect 'resume without --approve is refused here too' refused 'Pass --approve' pipeline resume $ID
    pipeline resume $ID --approve 2>&1 | tee -a $T/resume.log
    expect "review's revert to tests waits for approval too" jq -e '.status == "paused" and .current == "review" and .pause.pendingRevert.target == "tests"' $R/state.json
    pipeline resume $ID --goto implement --note 'make add.sh handle zero' 2>&1 | tee -a $T/resume.log
    expect "the human's goto took the run to implement" grep -q '"stage":"implement","msg":"running implement' <(tail -n 30 $R/log.jsonl)
    expect "its author was told the human's note" section_has 'implement-author-0 #4' 'Address this first' 'The human sent the run here: make add.sh handle zero'
    expect "and what the reviewers had asked for" section_has 'implement-author-0 #4' 'Address this first' 'The reviewers had asked for a revert to tests: Reviewer claude (sends to tests): Zero case untested'
    expect 'and found its code still in the tree' grep -qF -- "$DRAFT" $FAKE_ROOT/found-implement-author-0-4.add.sh
    expect 'the note joined the run notes' section_has 'implement-author-0 #4' 'Notes from the human running this pipeline' 'make add.sh handle zero' ;;
  reviewfail)
    expect "the tests reviewer's block paused the run at tests" paused_at tests
    expect 'with every reviewer verdict in the message' jq -e '.pause.message | contains("glm: blocked: Needs a human decision on the zero case")' $R/state.json
    expect "and the tests author's revisit kept on the branch" grep -q 'add.sh 0 0' <(git -C $WT show HEAD:tests/add.test.sh)
    pipeline resume $ID 2>&1 | tee -a $T/resume.log
    expect 'the resumed tests author was told its draft is in place' visit_has 'tests-author-0 #4' 'previous draft is still in place'
    expect 'and why the stage stopped' section_has 'tests-author-0 #4' 'Address this first' 'Needs a human decision on the zero case'
    expect 'with no stale reason left over' lacks section_has 'tests-author-0 #4' 'Address this first' 'Zero case untested'
    expect "a reviewer's own commit was reset away" lacks git -C $WT cat-file -e HEAD:tests/reviewer-was-here.test.sh ;;
  watchfail)
    expect 'a driver failure watching one reviewer paused the run at review' paused_at review
    expect "naming it, with the other reviewer's verdict" jq -e '.pause.message | contains("The driver failed watching claude") and contains("The other reviewers said:\ncodex: advance")' $R/state.json
    expect "after waiting for that reviewer and resetting its edits" test -z "$(git -C $WT status --porcelain)"
    expect 'and finishing the reset' jq -e 'has("authorCommit") | not' $R/state.json
    finish ;;
esac

expect 'run reached DONE' jq -e '.status == "done"' $R/state.json
expect "the branch is $BR, read back from the workspace" jq -e --arg b $BR '.branch == $b' $R/state.json
expect "the run ended on its own branch, though ship's author switched to another" test "$(git -C $WT branch --show-current)" = $BR
HUMAN='chore: edits made while the run was paused' # the spec edit at the approval pause
case "${FAKE_MODE:-}" in
  specrevise) SUBJECTS="docs: spec-author-0 visit 5|$HUMAN|test: tests-author-0 visit 2|feat: implement-author-0 visit 2|test: tests-author-0 visit 3|chore: ship-author-0 visit 1" ;;
  badrevert) SUBJECTS="docs: spec-author-0 visit 1|$HUMAN|test: tests-author-0 visit 2|test: tests-author-0 visit 3|feat: implement-author-0 visit 2|chore: ship-author-0 visit 1" ;;
  reviewfail) SUBJECTS="docs: spec-author-0 visit 2|$HUMAN|test: tests-author-0 visit 2|feat: implement-author-0 visit 2|test: tests-author-0 visit 4|chore: ship-author-0 visit 1" ;;
  interrupt) SUBJECTS="docs: spec-author-0 visit 1|$HUMAN|test: tests-author-0 visit 2|feat: implement-author-0 visit 3|test: tests-author-0 visit 3|chore: ship-author-0 visit 1" ;;
  route) SUBJECTS="docs: spec-author-0 visit 1|$HUMAN|test: tests-author-0 visit 2|feat: implement-author-0 visit 2|chore: ship-author-0 visit 1" ;; # tests' third visit changed nothing
  ship) SUBJECTS="docs: spec add.sh|$HUMAN|test: tests-author-0 visit 2|feat: implement-author-0 visit 2|test: tests-author-0 visit 3|chore: ship-author-0 visit 3" ;; # the spec author's own subject
  cap) SUBJECTS="docs: spec-author-0 visit 1|$HUMAN|test: tests-author-0 visit 2|feat: implement-author-0 visit 2|test: tests-author-0 visit 3|test: a case the human adds while paused|chore: ship-author-0 visit 1" ;;
  openspec-bad) SUBJECTS="docs: spec-author-0 visit 2|$HUMAN|test: tests-author-0 visit 2|feat: implement-author-0 visit 3|test: tests-author-0 visit 3|chore: ship-author-0 visit 1" ;;
  steward) SUBJECTS="docs: spec-author-0 visit 1|$HUMAN|test: tests-author-0 visit 2|feat: implement-author-0 visit 2|test: tests-author-0 visit 3|chore: ship-author-0 visit 1|fix: steward-author-0 visit 3" ;; # the loop-back and steward's second visit changed nothing
  steward-comments) SUBJECTS="docs: spec-author-0 visit 1|$HUMAN|test: tests-author-0 visit 2|feat: implement-author-0 visit 2|test: tests-author-0 visit 3|chore: ship-author-0 visit 1|fix: steward-author-0 visit 1|fix: steward-author-0 visit 3" ;; # steward's second visit only replied
  steward-unmarked) SUBJECTS="docs: main starts a changelog|refactor: main changes old.sh|test: main adds a test|docs: spec-author-0 visit 1|$HUMAN|test: tests-author-0 visit 2|feat: implement-author-0 visit 2|test: tests-author-0 visit 3|chore: ship-author-0 visit 1" ;; # ship's second visit changed nothing
  steward-steer) SUBJECTS="docs: spec-author-0 visit 1|$HUMAN|test: tests-author-0 visit 2|feat: implement-author-0 visit 2|test: tests-author-0 visit 3|chore: ship-author-0 visit 1|feat: implement-author-0 visit 4" ;; # ship's second visit changed nothing
  steward-rebase) SUBJECTS="docs: main moves on|feat: main changes what add.sh must do|docs: main starts a changelog|docs: main rewrites its changelog|docs: spec-author-0 visit 1|$HUMAN|test: tests-author-0 visit 2|feat: implement-author-0 visit 2|test: tests-author-0 visit 3|chore: ship-author-0 visit 1|fix: steward-author-0 visit 1" ;; # main's commits first, under the run's
  *) SUBJECTS="docs: spec-author-0 visit 1|$HUMAN|test: tests-author-0 visit 2|feat: implement-author-0 visit 2|test: tests-author-0 visit 3|chore: ship-author-0 visit 1" ;;
esac
expect "the human's spec edit at the approval pause survived to DONE" grep -q 'AC-2 (the human)' $WT/$SPECFILE
expect "each stage's visit is one commit on the run's branch, its subject from the stage's type and its last author's summary, and an empty visit none" \
  test "$(git -C $WT log --reverse --format=%s main..$BR | paste -sd '|' -)" = "$SUBJECTS"
TV=3; [ "${FAKE_MODE:-}" = badrevert ] && TV=4 # the tests visit after the first loop-back from a later stage
IV=3; case "${FAKE_MODE:-}" in authorrevert|interrupt|openspec-bad) IV=4 ;; esac # implement's visit after review sent the run back
expect "the resume's note reached every later stage" section_has 'ship-author-0 #1' 'Notes from the human running this pipeline' 'keep it POSIX'
if [ -n "$OS" ]; then
  expect "implement's context names its paths, with tasks.md the one exception" visit_has 'implement-author-0 #1' 'Never modify: `openspec/changes/demo/**`, `**/tests/**`, `openspec/**`, except `openspec/changes/demo/tasks.md`'
else
  expect "implement's context names its paths" visit_has 'implement-author-0 #1' 'Never modify: `docs/specs/demo.md`, `**/tests/**`'
fi
expect "implement's edit to the tests was undone" grep -qF 'sh src/add.sh 2 3' $WT/tests/add.test.sh
case "${FAKE_MODE:-}" in badrevert|openspec-livespec) ;; *) # whose first implement turns don't touch the tests
  expect 'and its retry was told which file' visit_has 'implement-author-0 #2' 'Your edits to `tests/add.test.sh` were undone'
  expect "while implement's own work was kept for that retry" grep -q 'echo nope' $FAKE_ROOT/found-implement-author-0-2.add.sh ;;
esac
expect "the tests reviewer's invalid verdict got one nudge" grep -q '"stage":"tests","msg":"invalid verdict' $R/log.jsonl
expect 'and its rewrite was taken' grep -q '"msg":"reviewer glm: advance"' $R/log.jsonl
expect "the tests reviewer's revert to tests became a revision round" grep -q '"stage":"tests","msg":"revise (1/4)' $R/log.jsonl
expect 'whose author found its draft in place' visit_has 'tests-author-0 #2' 'Your previous draft is still in place'
expect 'the review stage ran its gate before its reviewers' test "$(grep -n '"stage":"review","msg":"gate:' $R/log.jsonl | head -1 | cut -d: -f1)" -lt "$(grep -n '"stage":"review","msg":"launched reviewer' $R/log.jsonl | head -1 | cut -d: -f1)"
expect "the loop-back to tests kept implement's code in the tree" grep -qF -- "$DRAFT" $FAKE_ROOT/found-tests-author-0-$TV.add.sh
expect "and tests found its own last tests there too" grep -qF -- 'src/add.sh -1 1' $FAKE_ROOT/found-tests-author-0-$TV.test.sh
if [ "${FAKE_MODE:-}" != route ]; then
  expect 'a single revert target adds no disagreement line' lacks visit_has "tests-author-0 #$TV" 'named different stages'
fi
expect 'the red gate reported instead of gating, since the branch had code' grep -q '"msg":"red gate not enforced: the branch already has code' $R/log.jsonl
expect 'and the tests reviewer saw the result' section_has "tests-reviewer-1 #$TV" 'The test suite now' 'passes. The branch already has code'
expect 'and was told the stage ran before' visit_has "tests-reviewer-1 #$TV" 'This stage ran before'
expect 'implement found its code on re-entry' grep -qF -- "$DRAFT" $FAKE_ROOT/found-implement-author-0-3.add.sh
expect 'its revisit section carries the review reason' section_has "implement-author-0 #$IV" 'Why the run came back through here' 'Zero case untested'
expect 'and tells it to update its work, not start over' visit_has "implement-author-0 #$IV" 'its work is still in the tree'
expect 'review saw why the run came back' visit_has 'review-reviewer-1 #2' '## Why the run came back through here'
expect 'ship, after review advanced, did not' lacks visit_has 'ship-author-0 #1' 'Why the run came back through here'
expect "implement's deletion survived the loop-back" test ! -e $WT/src/old.sh
expect "a reviewer's edit was reset" grep -q '"stage":"review","msg":"discarding edits made by reviewers"' $R/log.jsonl
expect 'and is nowhere on the branch' test ! -e $WT/src/reviewer-scratch.txt -a -z "$(git -C $WT log --format=%H main..$BR -- src/reviewer-scratch.txt)"
expect 'a non-ASCII test file passed the write policy' git -C "$WT" cat-file -e "HEAD:tests/$(printf 'caf\303\251').test.sh"
expect 'the red gate ran at tests' test -n "$(ls $R/artifacts | grep -- '-tests-a1-red.log$')"
if [ -n "$OS" ]; then
  expect "the preset's implement check ran" grep -q '"stage":"implement","msg":"gate: test -s openspec/changes/demo/tasks.md"' $R/log.jsonl
  expect 'the spec author got spec.openspec.md' visit_has 'spec-author-0 #1' '.pipeline/run/prompts/spec.openspec.md'
  expect 'and its context names the change to scaffold' section_has 'spec-author-0 #1' 'Spec format' 'openspec new change demo`'
  expect 'tasks.md is on the branch' git -C $WT cat-file -e HEAD:openspec/changes/demo/tasks.md
  expect 'and the living spec is untouched' git -C $WT diff --quiet main HEAD -- openspec/specs
  if [ "${FAKE_MODE:-}" = openspec ]; then
    expect 'start took the proposal origin/main already had' grep -qF 'origin/main already has openspec/changes/demo, so the spec stage starts from it.' $T/start.log
    expect "and the spec author found it as its first draft" grep -qF 'merged ahead of its code' $FAKE_ROOT/found-spec-author-0-1.proposal.md
  fi
else
  expect "the profile's implement check ran" grep -q '"stage":"implement","msg":"gate: test -s src/add.sh"' $R/log.jsonl
fi
case "${FAKE_MODE:-}" in
  openspec-bad)
    expect "validate's failure became the spec author's retry reason" section_has 'spec-author-0 #2' 'Address this first' 'ran `openspec validate demo --type change --strict` and it failed'
    expect 'quoting what validate said' section_has 'spec-author-0 #2' 'Address this first' 'ADDED "Add two numbers" must include at least one scenario'
    expect 'implement without tasks.md was retried' section_has 'implement-author-0 #3' 'Address this first' 'ran `test -s openspec/changes/demo/tasks.md` and it failed' ;;
  openspec-livespec)
    expect "implement's edit to the living spec was undone, and its retry told so" section_has 'implement-author-0 #2' 'Address this first' 'Your edits to `openspec/specs/x/spec.md` were undone' ;;
esac
expect "and ship's green gate ran the checks" grep -q '"stage":"ship","msg":"gate: true"' $R/log.jsonl
expect "with {base} standing for the run's base commit" grep -qF "\"msg\":\"gate: git merge-base --is-ancestor $BASE0 HEAD\"" $R/log.jsonl
expect 'as it does in the checks the context lists' visit_has 'implement-author-0 #1' "\`git merge-base --is-ancestor $BASE0 HEAD\`"
expect 'driver commits ran no git hooks' test ! -e $T/hooks-ran
expect 'nothing under .pipeline is tracked' test -z "$(git -C "$WT" ls-files .pipeline)"
expect 'a file a check left behind was never committed' test -z "$(git -C $WT log --format=%h $BR -- left-behind.txt)"
expect 'and is gone from the worktree, which the driver logged' test ! -e $WT/left-behind.txt -a -n "$(grep -m 1 'commands left in the tree: left-behind.txt' $R/log.jsonl)"
expect "the copied contract is the run's frozen one" cmp -s "$WT/.pipeline/run/prompts/_contract.md" "$R/prompts/_contract.md"
expect 'which kept the marker added after start' grep -q 'frozen after start' "$WT/.pipeline/run/prompts/_contract.md"
expect 'the launch prompt names CLAUDE.md' grep -q '^2\. CLAUDE\.md$' "$C"
expect 'context.md has a Spec format section' grep -q '^## Spec format$' "$C"
expect 'setup ran and logged' grep -q installing "$R/artifacts/setup.log"
expect 'a second start for the same slug is refused, as its workspace exists' refused 'already exists' pipeline start --slug demo --brief $T/brief.md --repo $REPO
expect 'and leaves no second run behind' test "$(ls $PIPELINE_HOME/runs | wc -l)" -eq 1
expect 'resuming the finished run is refused' refused 'already done' pipeline resume $ID
if [ "${FAKE_MODE:-}" = noignore ]; then
  expect 'the driver said it left the un-ignored settings file alone' grep -q "settings.local.json isn't ignored here" $R/log.jsonl
  expect 'and no agent ever launched with one' test -z "$(ls $FAKE_ROOT | grep '^claude-local-' || true)"
elif [ "${FAKE_MODE:-}" = symlink ]; then
  expect 'the driver said it left the shared settings alone' grep -q 'or is shared through a symlink' $R/log.jsonl
  expect 'so agents launched without its rules while .claude was the link' jq -e '.permissions.deny == ["WebFetch"]' $FAKE_ROOT/claude-local-spec-author-0-1.json
  expect 'and while the settings file was' jq -e '.permissions.deny == ["WebFetch"]' $FAKE_ROOT/claude-local-implement-author-0-2.json
  expect "the person's link is still a link" test -L $WT/.claude/settings.local.json
  expect 'to a file holding only their own settings' jq -e '.permissions.deny == ["WebFetch"] and .env.KEEP == "1"' $T/shared-claude/settings.local.json
else
  has_denies() { jq -e '.permissions.deny as $d | ["Agent", "Monitor", "Workflow", "CronCreate", "Bash(run_in_background:true)"] | all(. as $x | $d | index($x))' $FAKE_ROOT/claude-local-$1.json > /dev/null; }
  expect "the spec author launched with the driver's five deny rules" has_denies spec-author-0-1
  expect "merged into the repo's own settings" jq -e '(.permissions.deny | index("WebFetch")) and .env.KEEP == "1"' $FAKE_ROOT/claude-local-spec-author-0-1.json
  expect "review's first reviewer launched with them" has_denies review-reviewer-1-1
  expect 'and so did its second, alongside it' has_denies review-reviewer-2-1
  expect 'at DONE the repo is left with only its own' jq -e '.permissions.deny == ["WebFetch"] and .env.KEEP == "1"' $WT/.claude/settings.local.json
fi
if [ -n "${FAKE_HOOKLESS:-}" ]; then
  expect 'agents with no state hooks were watched by polling' grep -q 'reports no state hooks; watching its screen' $R/log.jsonl
fi
expect 'the approval pause notified the human' grep -qx 'demo: approval needed' $FAKE_ROOT/notify.log
expect 'and so did the finished run' grep -qx 'demo: done' $FAKE_ROOT/notify.log
pipeline status $ID > $T/status.log
expect 'status says the run is done at its last stage' grep -q "^$ID: done at $(jq -r '.stages[-1].id' $T/run/templates/smoke.json)" $T/status.log
pipeline log $ID --verdicts > $T/verdicts.log
expect 'log --verdicts shows each verdict with its reason' grep -qF 'reason: Zero case untested; add a test first.' $T/verdicts.log
CAF=$FAKE_ROOT/caffeinate.log
expect 'agent launches held the Mac awake, and every hold ended, released or with the driver' test "$(grep -c '^start' $CAF)" -gt 0 -a "$(grep -c '^start' $CAF)" = "$(grep -cE '^(stop|gone)' $CAF)"
expect 'the driver released them itself, not only by exiting' grep -q '^stop' $CAF
expect 'and nothing else' lacks grep -q 'launched' $T/verdicts.log
if [ -z "${FAKE_MODE:-}" ]; then # a second run, whose agents Paradev opens as chats
  FAKE_CHAT=1 pipeline start --slug chat --brief $T/brief.md --repo $REPO > $T/chat.log 2>&1
  RC=$PIPELINE_HOME/runs/$(ls $PIPELINE_HOME/runs | grep -vx "$ID")
  expect 'a run whose agent Paradev opens as a chat pauses at once, saying how to fix it' jq -e '.status == "paused" and (.pause.message | contains("Turn off chat in Paradev'"'"'s Settings → Behavior"))' $RC/state.json
  expect 'without retrying' jq -e '[.history[] | select(.event == "retry")] == []' $RC/state.json
  expect 'and closes the chat, so it does no work unwatched' test -e $FAKE_ROOT/closed-session-chat-1
fi

echo "$fails failed"
[ "$fails" = 0 ]
