#!/usr/bin/env bash
# Makes the practice project the README's quick start runs superpipe on. Its origin is a local folder, so a run needs no
# GitHub, and it has a superpipe folder of its own (PIPELINE_HOME), so ~/.superpipe is left alone.
set -euo pipefail
D=$HOME/superpipe-demo
[ ! -e "$D" ] || { echo "$D already exists. See \"Remove the demo\" in superpipe's README." >&2; exit 1; }
# GIT_DIR and the like would point these commands at another repo.
unset $(git rev-parse --local-env-vars)
# The commit below fails without a git identity, say. This only ever removes a folder made here: one that was there already stopped the script above.
trap '[ $? = 0 ] || rm -rf "$D"' EXIT
mkdir -p "$D/greeter" "$D/home/repos" "$D/home/templates"
git init -q --bare -b main "$D/origin.git"
cd "$D/greeter"
git init -q -b main
git remote add origin "$D/origin.git"
# A person's own hooks or signing could fail the commits here and in the run.
git config core.hooksPath /dev/null
git config commit.gpgsign false
# Or a package.json in their home folder could make these files ES modules.
echo '{ "type": "commonjs" }' > package.json
cat > greet.js <<'JS'
function greet(name) {
  return `Hello, ${name}!`;
}

module.exports = { greet };

if (require.main === module) console.log(greet(process.argv[2] ?? 'world'));
JS
cat > greet.test.js <<'JS'
const assert = require('node:assert');
const test = require('node:test');
const { greet } = require('./greet.js');

test('greets by name', () => assert.equal(greet('Ada'), 'Hello, Ada!'));
JS
printf 'node_modules/\n.claude/settings.local.json\n' > .gitignore
git add -A
git commit -qm 'feat: greet by name'
git push -q -u origin main

cat > "$D/brief.md" <<'MD'
Add a `--shout` flag to greet.js. `node greet.js Ada --shout` prints `HELLO, ADA!`.
Without the flag, the output stays as it is.
MD
cat > "$D/home/repos/greeter.json" <<JSON
{
  "remote": "$D/origin.git",
  "commands": { "test": "node --test" },
  "paths": { "spec": ["docs/specs/{slug}.md"], "specDoc": "docs/specs/{slug}.md", "tests": ["**/*.test.js"] }
}
JSON
echo '{ "template": "demo" }' > "$D/home/config.json"
cat > "$D/home/templates/demo.json" <<'JSON'
{
  "stages": [
    { "id": "spec", "author": { "agent": "claude", "model": "sonnet", "effort": "low" }, "writes": ["{paths.spec}"], "commitType": "docs" },
    { "id": "approve-spec", "human": true },
    { "id": "tests", "author": { "agent": "claude", "model": "sonnet", "effort": "low" }, "writes": ["{paths.tests}"], "gate": "red", "commitType": "test" },
    { "id": "implement", "author": { "agent": "claude", "model": "sonnet", "effort": "low" }, "writes": ["**"], "forbids": ["{paths.spec}", "{paths.tests}"], "gate": "green", "commitType": "feat" }
  ]
}
JSON
echo "Made the demo project in $D"
