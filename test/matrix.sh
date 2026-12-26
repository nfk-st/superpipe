#!/usr/bin/env bash
# Every smoke configuration in turn, then test/profile.sh, with a pass/fail table. Exits non-zero if any fails.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); LOGS=$(mktemp -d)
CONFIGS=(
  'default'
  'wait FAKE_NO_WAIT='
  'hookless FAKE_NO_WAIT= FAKE_HOOKLESS=1 PIPELINE_STATE_GRACE_MS=500'
  'faults FAKE_MODE=faults'
  'fatal FAKE_MODE=faults FAKE_FATAL=custom-quota-wall'
  'claudelimit FAKE_MODE=faults FAKE_QUOTA=claude'
  'flaky FAKE_MODE=flaky'
  'hang FAKE_MODE=hang'
  'rewrites FAKE_MODE=rewrites'
  'greentests FAKE_MODE=greentests'
  'specrevise FAKE_MODE=specrevise'
  'specrevise-forever FAKE_MODE=specrevise-forever'
  'badrevert FAKE_MODE=badrevert'
  'watchfail FAKE_MODE=watchfail FAKE_NO_WAIT='
  'authorrevert FAKE_MODE=authorrevert'
  'reviewfail FAKE_MODE=reviewfail'
  'interrupt FAKE_MODE=interrupt'
  'cap FAKE_MODE=cap'
  'route FAKE_MODE=route'
  'noverdict FAKE_MODE=noverdict'
  'noignore FAKE_MODE=noignore'
  'symlink FAKE_MODE=symlink'
  'ship FAKE_MODE=ship'
  'openspec FAKE_MODE=openspec'
  'openspec-bad FAKE_MODE=openspec-bad'
  'openspec-livespec FAKE_MODE=openspec-livespec'
  'interactive FAKE_MODE=interactive'
  'interactive-wait FAKE_MODE=interactive FAKE_NO_WAIT='
  'interactive-silent FAKE_MODE=interactive-silent FAKE_NO_WAIT='
  'steward FAKE_MODE=steward'
  'steward-idle FAKE_MODE=steward-idle'
  'steward-comments FAKE_MODE=steward-comments'
  'steward-rebase FAKE_MODE=steward-rebase'
  'steward-unmarked FAKE_MODE=steward-unmarked'
  'steward-steer FAKE_MODE=steward-steer'
  'profile'
)

failed=0
for c in "${CONFIGS[@]}"; do
  read -r name vars <<< "$c"
  script=smoke.sh; [ "$name" = profile ] && script=profile.sh
  # shellcheck disable=SC2086 # vars is a list of NAME=value words
  if env $vars bash "$HERE/$script" > "$LOGS/$name.log" 2>&1; then result=pass; else result=FAIL; failed=$((failed + 1)); fi
  printf '%-18s %s  %3s ok\n' "$name" "$result" "$(grep -c '^ok' "$LOGS/$name.log")"
done
echo "${#CONFIGS[@]} configurations, $failed failed. Logs: $LOGS"
[ "$failed" = 0 ]
