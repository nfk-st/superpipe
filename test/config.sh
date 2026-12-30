#!/usr/bin/env bash
# `superpipe config`: what a profile, the operator's config and a template resolve to, and what each is refused for.
# Then the refusals that need no run: an unknown run, a missing brief, an old Node. No Paradev, no network.
set -euo pipefail
. "$(dirname "$0")/lib.sh"
mkdir -p $REPO $H/repos $H/templates && cd $REPO && git init -q -b main
# Profiles match on remoteKey, so this scp form must match the profile's https one.
git remote add origin git@github.com:Acme/Widget.git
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
expect 'the operator limits merge key by key over defaults.json' json '.limits.stallSec == 1 and .limits.maxTransitions == 25' $T/config.json
expect 'the approval stages are human, and spec pauses before a revert to it' \
  json '([.stages[] | select(.human) | .id] == ["approve-spec","approve-ship"]) and (.stages[] | select(.id == "spec") | .approveRevert == true)' $T/config.json
expect 'grill, first, talks with the human' stage grill '.interactive == true' $T/config.json

# A home with that one change is refused, saying why: rejects <what> <why> <file in the home> <filter>
rejects() { alt bad "$3" "$4"; expect "$1" refused "$2" using bad config --repo $REPO; }

alt nopush repos/widget.json '. + { "ship": { "push": false } }'
using nopush config --repo $REPO > $T/nopush.json
expect 'with pushing off there is no PR to watch, so the run ends at ship' json '[.stages[].id][-2:] == ["approve-ship","ship"]' $T/nopush.json

alt openspec repos/widget.json '. + { "preset": "openspec" } | del(.paths.spec, .paths.specDoc)'
using openspec config --repo $REPO > $T/openspec.json
expect "the openspec preset's checks land on spec" stage spec '.checks == ["test -s openspec/changes/{slug}/proposal.md", "openspec validate {slug} --type change --strict"]' $T/openspec.json
expect "while the profile's own implement checks replace the preset's" stage implement '.checks == ["test -s src/add.sh"] and .forbiddenExcept == ["openspec/changes/{slug}/tasks.md"]' $T/openspec.json

rejects 'a profile that picks the template is refused' 'sets template' repos/widget.json '. + { "template": "default" }'
rejects "and so is one that sets a stage's lineup or gate" 'sets stages.spec.author, stages.spec.gate' repos/widget.json '.stages.spec = { "author": { "agent": "claude" }, "gate": "green" }'
rejects 'an override for a stage the template lacks is refused' 'has no stage "deploy"' config.json '.stages.deploy = { "author": { "agent": "claude" } }'
rejects 'and so is an override key no stage has' 'unknown key(s) reviewer' config.json '.stages.review = { "reviewer": [{ "agent": "codex" }] }'
rejects "and so is a key at the top of the operator config that's misspelt, or only a profile's" 'config.json has unknown key(s) limit, preset' config.json '. + { "limit": { "stallSec": 9 }, "preset": "openspec" }'
rejects 'or inside its limits' "config.json's limits has unknown key(s) stalSec" config.json '.limits.stalSec = 9'
rejects "and so is a profile's ship that isn't an object, which would push all the same" '"ship" must be an object' repos/widget.json '. + { "ship": false }'
rejects 'an unknown template is refused' 'No template named "nope"' config.json '. + { "template": "nope" }'
rejects 'a profile missing its test command is refused' 'is missing commands.test' repos/widget.json 'del(.commands.test)'
rejects 'and so is an unknown preset' 'has preset "rst"' repos/widget.json '. + { "preset": "rst" }'
rejects 'an empty fatal phrase is refused, since it would match every screen' 'fatalPhrases must be a list of non-empty strings' config.json '. + { "fatalPhrases": ["quota", " "] }'
rejects "as is a string where a stage's paths belong, which would stand for its characters" 'stages.implement.extraForbidden must be a list of non-empty strings, and it'"'"'s "infra/**"' repos/widget.json '.stages.implement.extraForbidden = "infra/**"'
rejects 'or its checks' 'stages.implement.checks must be a list' repos/widget.json '.stages.implement.checks = "test -s src/add.sh"'
rejects "or the repo's" 'commands.checks must be a list' repos/widget.json '.commands.checks = "npm run lint"'
rejects "and a lone reviewer that isn't in a list, whose review would be skipped" 'stages.spec.reviewers must be a list of agents' config.json '.stages.spec.reviewers = { "agent": "codex" }'
alt nulls config.json '.stages.spec.reviewers = null | .stages.spec.checks = null | .stages.implement.writes = null | .stages.implement.forbids = null'
using nulls config --repo $REPO > $T/nulls.json
expect 'null clears a list the template or a preset gave' stage spec '.reviewers == null and .checks == null' $T/nulls.json
expect "and a stage's paths, which then name no files" node --input-type=module -e '
  const { writePolicy } = await import(process.argv[1]);
  const cfg = JSON.parse((await import("node:fs")).readFileSync(process.argv[2], "utf8"));
  if (writePolicy(cfg, "demo", cfg.stages.find((s) => s.id === "implement")).allows("src/add.sh")) process.exit(1);
' $P/src/driver.ts $T/nulls.json
git remote set-url origin git@github.com:acme/other.git
expect 'a repo with no profile for its remote is refused' refused 'whose "remote" is github.com/acme/other' pipeline config --repo $REPO
expect 'saying how to make one' grep -qF "run \`superpipe profile --repo $REPO\`" $T/refused.log
git remote set-url origin git@github.com:Acme/Widget.git

# tpl <name> <template JSON>: a home whose operator picks that template, which lives in the home.
tpl() { alt "t-$1" config.json ". + { \"template\": \"$1\" } | del(.stages)"; echo "$2" > $T/t-$1/templates/$1.json; }
rejects_tpl() { tpl bad "$3"; expect "$1" refused "$2" using t-bad config --repo $REPO; }
rejects_tpl 'a template with two stages of one id is refused' 'has two stages called implement' '{ "stages": [ { "id": "implement", "author": { "agent": "codex" } }, { "id": "implement", "human": true } ] }'
rejects_tpl 'and so is a stage id that is not lowercase words' '"Build Step" isn'"'"'t one' '{ "stages": [ { "id": "Build Step", "author": { "agent": "codex" } } ] }'
rejects_tpl 'and so is a key no stage has' 'unknown key(s) gates' '{ "stages": [ { "id": "implement", "author": { "agent": "codex" }, "gates": "green" } ] }'
rejects_tpl 'and so is a human stage with an author' "is a human stage, so it can't have an author" '{ "stages": [ { "id": "implement", "human": true, "author": { "agent": "codex" } } ] }'
rejects_tpl "and so is a stage that is neither human nor has an agent" 'has no author or reviewers' '{ "stages": [ { "id": "implement", "gate": "green" } ] }'
rejects_tpl 'and so is an interactive stage with no author to talk' 'is interactive, so it needs an author' '{ "stages": [ { "id": "implement", "reviewers": [{ "agent": "codex" }], "interactive": true } ] }'
rejects_tpl 'and so is a watch other than "pr"' 'has watch true; use "pr"' '{ "stages": [ { "id": "implement", "author": { "agent": "codex" }, "watch": true } ] }'
rejects_tpl 'and a watch with no author to act on it' 'watches the PR, so it needs an author' '{ "stages": [ { "id": "implement", "reviewers": [{ "agent": "codex" }], "watch": "pr" } ] }'
rejects_tpl 'and a watch with a stage after it, which would never run' 'so it must be the last stage' '{ "stages": [ { "id": "implement", "author": { "agent": "codex" }, "watch": "pr" }, { "id": "check", "human": true } ] }'
rejects_tpl 'and so is a gate other than red or green' 'has gate "amber"' '{ "stages": [ { "id": "implement", "author": { "agent": "codex" }, "gate": "amber" } ] }'
rejects_tpl 'and so is a path the profile has no name for' 'uses {paths.tset}' '{ "stages": [ { "id": "implement", "author": { "agent": "codex" }, "writes": ["{paths.tset}"] } ] }'

for c in status resume log; do expect "$c names a run that doesn't exist" refused "No run called nope in $H/runs." pipeline $c nope; done
expect "start names a brief that doesn't exist" refused "Couldn't read the --brief file: ENOENT" pipeline start --slug x --brief $T/nope.md --repo $REPO
mkdir $T/old-node && printf '#!/bin/sh\n[ "$1" = --version ] && echo v22.10.0 && exit\nexit 1\n' > $T/old-node/node && chmod +x $T/old-node/node
expect "a Node that can't run TypeScript is refused, naming its version" refused 'superpipe needs Node 22.18 or later, and `node` here is v22.10.0.' env PATH=$T/old-node:$PATH $T/bin/superpipe config --repo $REPO
expect 'and so is none at all' refused "there's no \`node\` on your PATH" env PATH=$T/no-node $T/bin/superpipe config --repo $REPO

expect 'help prints the commands and exits 0' test "$(pipeline help > $T/help.log; echo $?)" = 0 -a "$(command grep -c '^superpipe' $T/help.log)" -gt 5
expect 'bare superpipe, outside a terminal, still prints them and exits 1' test "$(pipeline < /dev/null > $T/bare.log 2>&1; echo $?)" = 1 -a "$(cmp -s $T/help.log $T/bare.log && echo same)" = same

finish
