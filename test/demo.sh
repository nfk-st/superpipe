#!/usr/bin/env bash
# The README's quick start in a temporary HOME: demo.sh, then a run on the project it makes. No Paradev, no network.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); P=$(dirname "$HERE"); T=$(cd "$(mktemp -d)" && pwd -P)
fails=0
expect() { local what=$1; shift; if "$@"; then echo "ok   $what"; else echo "FAIL $what"; fails=$((fails + 1)); fi; }
refused() { local why=$1; shift; ! "$@" > $T/refused.log 2>&1 && grep -qF -- "$why" $T/refused.log; }
export HOME=$T GIT_CONFIG_GLOBAL=$T/.gitconfig GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
D=$T/superpipe-demo REPO=$T/superpipe-demo/greeter
export REPO PIPELINE_HOME=$D/home PIPELINE_CLAUDE_CONFIG=$T/claude.json PARADEV_BIN=$HERE/fake-paradev.mjs FAKE_ROOT=$T/root FAKE_MODE=demo FAKE_NO_WAIT=1 PIPELINE_POLL_MS=200
mkdir -p $T/bin $FAKE_ROOT && ln -s $P/bin/superpipe $T/bin/superpipe
# A gh that fails: the demo mustn't need one.
printf '#!/bin/sh\nexit 0\n' > $T/bin/claude && printf '#!/bin/sh\nexit 1\n' > $T/bin/gh && chmod +x $T/bin/claude $T/bin/gh && export PATH=$T/bin:$PATH
echo "{ \"projects\": { \"$REPO\": { \"hasTrustDialogAccepted\": true } } }" > $PIPELINE_CLAUDE_CONFIG
# Where Claude Code itself writes it, so the default path is tested too.
mkdir -p $T/.claude && echo '{ "skipDangerousModePermissionPrompt": true }' > $T/.claude/settings.json

# What a person's own setup could break it with, left in place for the runs below: a hook that fails, signing with no
# key, and a home folder whose package.json makes every .js file an ES module.
mkdir $T/hooks && for h in commit-msg pre-push; do printf '#!/bin/sh\nexit 1\n' > $T/hooks/$h && chmod +x $T/hooks/$h; done
git config --global core.hooksPath $T/hooks && git config --global commit.gpgsign true && git config --global gpg.program false && git config --global user.useConfigOnly true
echo '{ "type": "module" }' > $T/package.json
no_identity() { env -u GIT_AUTHOR_NAME -u GIT_AUTHOR_EMAIL -u GIT_COMMITTER_NAME -u GIT_COMMITTER_EMAIL bash $P/demo.sh; }
expect 'demo.sh is refused with no git identity' refused 'Please tell me who you are' no_identity
printf '#!/bin/sh\n[ "$1" = push ] && { echo no push >&2; exit 1; }\nexec %s "$@"\n' "$(command -v git)" > $T/bin/git && chmod +x $T/bin/git
expect 'and one that fails partway' refused 'no push' bash $P/demo.sh
rm $T/bin/git
expect 'leaves nothing behind, so the next can start clean' test ! -e $D
git init -q $T/mine
expect 'demo.sh makes the project' env GIT_DIR=$T/mine/.git bash $P/demo.sh
expect 'and nothing in a repo GIT_DIR names' test -z "$(git -C $T/mine for-each-ref; git -C $T/mine remote)"
expect 'and will not write over it' refused 'already exists' bash $P/demo.sh
expect 'its profile passes the check' superpipe profile check --repo $REPO
expect 'start runs to the approval' superpipe start --slug shout --brief $D/brief.md --repo $REPO
ID=$(ls $PIPELINE_HOME/runs)
expect 'and pauses there' jq -e '.status == "paused" and .current == "approve-spec"' $PIPELINE_HOME/runs/$ID/state.json
expect 'the approval runs to the end' superpipe resume $ID --approve
expect 'and the run is done' jq -e '.status == "done"' $PIPELINE_HOME/runs/$ID/state.json
superpipe start --slug ahead --brief $D/brief.md --repo $REPO > /dev/null
ID2=$(ls $PIPELINE_HOME/runs | grep '^ahead-')
expect 'steer goes ahead past an approval with --approve' superpipe steer $ID2 --to implement --approve
expect 'running nothing in between' jq -e '.status == "done" and (.history | any(.stage == "tests") | not)' $PIPELINE_HOME/runs/$ID2/state.json
git -C $REPO merge -q shout
expect 'whose branch, merged, shouts' test "$(cd $REPO && node greet.js Ada --shout)" = 'HELLO, ADA!'
expect 'and still greets' test "$(cd $REPO && node greet.js Ada)" = 'Hello, Ada!'
expect 'with nothing written to ~/.superpipe' test ! -e $T/.superpipe

echo "$fails failed"
[ "$fails" = 0 ]
