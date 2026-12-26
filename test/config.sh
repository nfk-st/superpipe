#!/usr/bin/env bash
# `superpipe config`: what a profile, the operator's config and a template resolve to, and what each is refused for.
# Then the refusals that need no run: an unknown run, a missing brief, an old Node. No Paradev, no network.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); P=$(dirname "$HERE"); T=$(mktemp -d)
export PIPELINE_HOME=$T/home
REPO=$T/repo H=$PIPELINE_HOME
mkdir -p $REPO $H/repos $H/templates && cd $REPO && git init -q -b main
# Profiles match on remoteKey, so this scp form must match the profile's https one.
git remote add origin git@github.com:Acme/Widget.git
# Through a symlink, as `npm link` installs it.
mkdir -p $T/bin && ln -s $P/bin/superpipe $T/bin/superpipe
pipeline() { $T/bin/superpipe "$@"; }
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
expect 'saying how to make one' grep -qF "run \`superpipe profile --repo $REPO\`" $T/refused.log
git remote set-url origin git@github.com:Acme/Widget.git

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

# What anyone can mistype, or not have yet, on the way to a first run.
for c in status resume log; do expect "$c names a run that doesn't exist" refused "No run called nope in $H/runs." pipeline $c nope; done
expect "start names a brief that doesn't exist" refused "Couldn't read the --brief file: ENOENT" pipeline start --slug x --brief $T/nope.md --repo $REPO
mkdir $T/old-node && printf '#!/bin/sh\n[ "$1" = --version ] && echo v22.10.0 && exit\nexit 1\n' > $T/old-node/node && chmod +x $T/old-node/node
old_node() { PATH=$T/old-node:$PATH pipeline "$@"; }
expect "a Node that can't run TypeScript is refused, naming its version" refused 'superpipe needs Node 22.18 or later, and `node` here is v22.10.0.' old_node config --repo $REPO
mkdir $T/no-node && for c in sh dirname realpath; do ln -s "$(command -v $c)" $T/no-node/$c; done
no_node() { PATH=$T/no-node pipeline "$@"; }
expect 'and so is none at all' refused "there's no \`node\` on your PATH" no_node config --repo $REPO

echo "$fails failed"
[ "$fails" = 0 ]
