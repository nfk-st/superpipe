# Sourced first by each shell test: a temporary home, the command, and the asserts.
# `git rebase --exec` and git's hooks set GIT_DIR, which would point the tests' git commands at this repo.
unset $(git rev-parse --local-env-vars)
HERE=$(cd "$(dirname "$0")" && pwd); P=$(dirname "$HERE")
# `finish` deletes $T, and `cd ""` would leave it naming the current folder.
T=$(mktemp -d) && T=$(cd "$T" && pwd -P) || exit 1
export PIPELINE_HOME=$T/run
REPO=$T/repo H=$PIPELINE_HOME
# Through a symlink, as `npm link` installs it.
mkdir -p $T/bin && ln -s $P/bin/superpipe $T/bin/superpipe
pipeline() { $T/bin/superpipe "$@"; }
fails=0
expect() { local what=$1; shift; if "$@"; then echo "ok   $what"; else echo "FAIL $what"; fails=$((fails + 1)); fi; }
refused() { local why=$1; shift; ! "$@" > $T/refused.log 2>&1 && grep -qF -- "$why" $T/refused.log; }
json() { jq -e "$1" "$2" > /dev/null; }
finish() {
  echo "$fails failed"
  [ "$fails" = 0 ] || { echo "Files kept in $T"; exit 1; }
  cd / && rm -rf "$T" || true # a process the test left behind can still be writing there
  exit 0
}
# A copy of the home with one of its files changed by a jq filter: alt <name> <file in the home> <filter>
alt() { rm -rf $T/$1; cp -R $H $T/$1; jq "$3" $H/$2 > $T/$1/$2; }
using() { local home=$1; shift; PIPELINE_HOME=$T/$home pipeline "$@"; }
