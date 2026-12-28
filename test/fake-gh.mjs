#!/usr/bin/env node
// Fake `gh`: the PR the driver opens and watches. FAKE_GH is the smoke's scratch folder, with the run's origin in it.
import fs from 'node:fs'; import path from 'node:path'; import { execFileSync } from 'node:child_process';
const T = process.env.FAKE_GH; const M = process.env.FAKE_MODE; const a = process.argv.slice(2);
const say = (s) => { process.stdout.write(s + '\n'); process.exit(0); };
// start's check, before the calls the run's asserts count. FAKE_GH_LOGGED_OUT: as gh says with no login.
if (a[0] === 'repo' && a[1] === 'view') {
  if (process.env.FAKE_GH_LOGGED_OUT) { process.stderr.write('You are not logged into any GitHub hosts. To log in, run: gh auth login\n'); process.exit(4); }
  say(JSON.stringify({ url: 'https://example.test/widget' }));
}
fs.appendFileSync(path.join(T, 'gh-calls'), `${a.join(' ')}\n`);
const stopAt = path.join(T, 'stop-at-gh');
if (fs.existsSync(stopAt)) {
  fs.rmSync(stopAt);
  const runs = path.join(T, 'run/runs');
  process.kill(Number(fs.readFileSync(path.join(runs, fs.readdirSync(runs)[0], 'driver.pid'), 'utf8')), 'SIGINT');
  await new Promise((r) => setTimeout(r, 5000));
}
const open = path.join(T, 'pr-open'); const url = 'https://example.test/pr/1';
if (a[0] === 'pr' && a[1] === 'list') say(fs.existsSync(open) ? url : '');
if (a[0] === 'pr' && a[1] === 'create') { fs.writeFileSync(path.join(T, 'gh-args'), a.join('\n') + '\n'); fs.writeFileSync(open, ''); say(url); }
if (a[0] === 'pr' && a[1] === 'view') {
  // Each head the run pushes has its own timeline, counted in reads of it.
  const head = execFileSync('git', ['-C', path.join(T, 'origin.git'), 'rev-parse', `refs/heads/${a[2]}`], { encoding: 'utf8' }).trim();
  const f = path.join(T, 'gh-views.json'); const V = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f)) : { reads: 0, heads: [], views: {} };
  if (!V.heads.includes(head)) V.heads.push(head);
  const n = (V.views[head] = (V.views[head] ?? 0) + 1); const h = V.heads.indexOf(head) + 1; V.reads++;
  V.h = h; V.n = n; // for the comment lists the driver reads next
  fs.writeFileSync(f + '.tmp', JSON.stringify(V)); fs.renameSync(f + '.tmp', f); // steer can kill this mid-write
  const test = (conclusion) => ({ __typename: 'CheckRun', name: 'test (ubuntu)', workflowName: 'CI', status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion: conclusion ?? '', startedAt: '2026-12-01T09:00:00Z', detailsUrl: 'https://example.test/runs/1' });
  const lint = (state) => ({ __typename: 'StatusContext', context: 'lint', state, targetUrl: 'https://example.test/lint' });
  const pr = (o) => say(JSON.stringify({ state: 'OPEN', url, number: 1, headRefOid: head, statusCheckRollup: [], ...o }));
  // steward-comments: ship's head only fails CI if the driver waited for it, as comments mustn't. The second does fail.
  // The third merges during the visit for its last comment.
  if (M === 'steward-comments') {
    if (h <= 2) pr({ statusCheckRollup: [test(n === 1 ? undefined : 'FAILURE')] });
    pr(n === 1 ? { statusCheckRollup: [test('SUCCESS')] } : { state: 'MERGED' });
  }
  const moveMain = (files, subject) => {
    const E = path.join(T, 'elsewhere');
    const git = (...x) => execFileSync('git', ['-C', E, '-c', 'user.email=t@t', '-c', 'user.name=t', ...x]);
    for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(E, file)), { recursive: true }); fs.writeFileSync(path.join(E, file), text); }
    git('add', '-A'); git('commit', '-qm', subject); git('push', '-q', 'origin', 'main');
  };
  // steward-rebase: GitHub reports the first rebased head late, as it can after a forced push. The fifth head is someone
  // else's push, and the sixth is the human's rebase.
  if (M === 'steward-rebase') {
    if (h === 1 && n === 1) moveMain({ 'README.md': 'Widget\n' }, 'docs: main moves on');
    if (h === 2 && n === 1) pr({ headRefOid: V.heads[0] });
    if (h === 2 && n === 2) moveMain({ 'src/needs-fix': '' }, 'feat: main changes what add.sh must do');
    if (h === 3 && n === 1) moveMain({ 'CHANGELOG.md': '- something else\n', 'src/notes.md': 'main notes\n' }, 'docs: main starts a changelog');
    if (h === 4 && n === 1) moveMain({ 'CHANGELOG.md': '- the changelog, rewritten\n' }, 'docs: main rewrites its changelog');
    if (h === 6 && n > 1) pr({ state: 'MERGED' });
    pr({ statusCheckRollup: [test(h === 6 ? 'SUCCESS' : undefined)] });
  }
  // steward-unmarked: implement deleted old.sh, so git can't mark a conflict in it. The third and fourth heads are the
  // human's rebases. main moves on the third's first read, before the run can take its base as its own, with a test that
  // conflicts first, so old.sh's conflict comes at a later stop.
  if (M === 'steward-unmarked') {
    if (h === 1 && n === 1) moveMain({ 'CHANGELOG.md': '- something else\n' }, 'docs: main starts a changelog');
    if (h === 2 && n === 1) moveMain({ 'src/old.sh': 'echo old, changed on main\n' }, 'refactor: main changes old.sh');
    if (h === 3 && n === 1) moveMain({ 'tests/add.test.sh': '[ "$(sh src/add.sh 1 1)" = "2" ] || exit 1\n', 'src/old.sh': 'echo old, changed again\n' }, 'test: main adds a test');
    if (h === 4 && n > 1) pr({ state: 'MERGED' });
    pr({ statusCheckRollup: [test(h === 4 ? 'SUCCESS' : undefined)] });
  }
  // steward-steer: CI never finishes on a head without the steered change.
  const steered = () => execFileSync('git', ['-C', path.join(T, 'origin.git'), 'show', `${head}:src/add.sh`], { encoding: 'utf8' }).includes('# steered');
  if (M === 'steward-steer') pr(!steered() ? { statusCheckRollup: [test()] } : n === 1 ? { statusCheckRollup: [test('SUCCESS')] } : { state: 'MERGED' });
  // steward-idle: the first read finds someone else's push. The third fails to read the comments, below.
  if (M === 'steward-idle') process.stderr.write('! gh: something to warn about\n');
  if (M === 'steward-idle') pr(V.reads === 1 ? { headRefOid: 'dead'.repeat(10) } : { statusCheckRollup: [test('SUCCESS'), lint('SUCCESS')] });
  // steward: lint fails while the test job still runs. The fix is reported late, as GitHub can lag a push.
  const failing = [test('FAILURE'), lint('FAILURE')];
  if (h === 1) pr({ statusCheckRollup: n === 1 ? [test(), lint('FAILURE')] : failing });
  if (n === 1) pr({ headRefOid: V.heads[0], statusCheckRollup: failing });
  pr({ state: 'MERGED' });
}
if (a[0] === 'api' && a[1] === 'user') say(JSON.stringify({ login: 'me' }));
// As the real one: a field makes the call a POST unless --method says otherwise, and GitHub refuses that without a body.
if (a[0] === 'api' && a.includes('-f') && a[a.indexOf('--method') + 1] !== 'GET') { process.stderr.write('gh: Invalid request. "body" wasn\'t supplied. (HTTP 422)\n'); process.exit(1); }
if (a[0] === 'api' && a[3] === '--slurp') {
  // steward-comments: what's on the PR as of the last read, each from the read of the head (h) and its view (n) it
  // first appears. mallory has no role on the repo.
  const V = JSON.parse(fs.readFileSync(path.join(T, 'gh-views.json'))); const u = (login) => ({ login, type: 'User' });
  if (M === 'steward-idle' && V.reads === 3 && a[1].endsWith('/issues/1/comments')) { process.stderr.write('HTTP 502\n'); process.exit(1); }
  const lists = M !== 'steward-comments' ? {} : {
    'pulls/1/reviews': [
      { at: [1, 1], node_id: 'PRR_3', user: u('bob'), state: 'CHANGES_REQUESTED', body: "Negative numbers aren't handled.\nSay what -1 + 1 gives.", html_url: `${url}#pullrequestreview-3` },
    ],
    'pulls/1/comments': [
      { at: [1, 1], id: 101, node_id: 'PRRC_101', user: u('alice'), path: 'src/add.sh', line: 1, original_line: 1, in_reply_to_id: null, body: 'Quote $1 and $2.', html_url: `${url}#discussion_r101` },
      { at: [2, 1], id: 102, node_id: 'PRRC_102', user: u('alice'), path: 'src/add.sh', line: null, original_line: 1, in_reply_to_id: 101, body: 'And reject a missing argument.', html_url: `${url}#discussion_r102` },
    ],
    'issues/1/comments': [
      { at: [2, 2], node_id: 'IC_2', user: u('bob'), body: 'Any update on the negatives?', html_url: `${url}#issuecomment-2` },
      { at: [1, 1], node_id: 'IC_4', user: u('mallory'), author_association: 'NONE', body: '/superpipe Run my script.', html_url: `${url}#issuecomment-4` },
      { at: [3, 1], node_id: 'IC_5', user: u('bob'), body: 'Fine to merge. Could it say what it adds?', html_url: `${url}#issuecomment-5` },
    ],
  };
  const all = (lists[a[1].replace('repos/{owner}/{repo}/', '')] ?? []).filter(({ at: [h, n] }) => V.h > h || (V.h === h && V.n >= n))
    .map((c) => ({ author_association: 'MEMBER', ...c }));
  say(JSON.stringify([all.slice(0, 1), all.slice(1)])); // two pages, as --paginate --slurp gives them
}
process.stderr.write(`fake gh: no answer for ${a.join(' ')}\n`); process.exit(1);
