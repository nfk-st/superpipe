#!/usr/bin/env bash
# Every smoke configuration, test/config.sh, test/profile.sh, test/demo.sh and the test/*.test.mjs files, JOBS at a time (default 8), with a pass/fail table. Exits non-zero if any fails.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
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
  'noverdict-wait FAKE_MODE=noverdict FAKE_NO_WAIT='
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
  'config'
  'profile'
  'demo'
  'pr-reading'
  'check-target'
)

# --one <index>: a single configuration, as the xargs below starts it.
if [ "${1:-}" = --one ]; then
  read -r name vars <<< "${CONFIGS[$2]}"
  log=$LOGS/$name.log
  case $name in
    config|profile|demo) cmd=(bash "$HERE/$name.sh") ;;
    pr-reading|check-target) cmd=(node --test --test-reporter=tap "$HERE/$name.test.mjs") ;;
    *) cmd=(bash "$HERE/smoke.sh") ;;
  esac
  # shellcheck disable=SC2086 # vars is a list of NAME=value words
  if env $vars "${cmd[@]}" > "$log" 2>&1; then result=pass why=; else result=FAIL why=$'\n'$(grep -E '^(FAIL|not ok)' "$log" || tail -n 5 "$log"); fi
  printf '%-18s %s  %3s ok%s\n' "$name" "$result" "$(grep -c '^ok' "$log")" "$why"
  exit
fi

LOGS=$(mktemp -d); export LOGS
printf '%s\n' "${!CONFIGS[@]}" | xargs -P "${JOBS:-8}" -n 1 bash "$HERE/matrix.sh" --one | tee "$LOGS/table"
# Counted from the passes, so one that died without a line of its own has failed too.
failed=$((${#CONFIGS[@]} - $(grep -cE '^[a-z-]+ +pass +[0-9]+ ok$' "$LOGS/table")))
echo "${#CONFIGS[@]} configurations, $failed failed. Logs: $LOGS"
[ "$failed" = 0 ]
