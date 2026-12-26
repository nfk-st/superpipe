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
fs.appendFileSync(path.join(T, 'gh-calls'), `${a[0]} ${a[1]}\n`);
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
  const test = (conclusion, at = '09:00') => ({ __typename: 'CheckRun', name: 'test (ubuntu)', workflowName: 'CI', status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion: conclusion ?? '', startedAt: `2026-12-01T${at}:00Z`, detailsUrl: 'https://example.test/runs/1' });
  const lint = (state) => ({ __typename: 'StatusContext', context: 'lint', state, targetUrl: 'https://example.test/lint' });
  const docs = { __typename: 'CheckRun', name: 'docs', workflowName: 'Docs', status: 'COMPLETED', conclusion: 'CANCELLED', detailsUrl: 'https://example.test/docs' };
  const pr = (o) => say(JSON.stringify({ state: 'OPEN', url, number: 1, headRefOid: head, statusCheckRollup: [], ...o }));
  // steward-comments: comments don't wait for the test job on ship's head. Its CI only fails if the driver waited.
  // The second head's CI fails after a visit that answered only comments. The third passes, and the PR merges.
  if (M === 'steward-comments') {
    if (h === 1) pr({ statusCheckRollup: [test(n === 1 ? undefined : 'FAILURE')] });
    if (h === 2) pr({ statusCheckRollup: [test(n === 1 ? undefined : 'FAILURE')] });
    pr(n === 1 ? { statusCheckRollup: [test('SUCCESS')] } : { state: 'MERGED' });
  }
  const moveMain = (files, subject) => {
    const E = path.join(T, 'elsewhere');
    const git = (...x) => execFileSync('git', ['-C', E, '-c', 'user.email=t@t', '-c', 'user.name=t', ...x]);
    for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(E, file)), { recursive: true }); fs.writeFileSync(path.join(E, file), text); }
    git('add', '-A'); git('commit', '-qm', subject); git('push', '-q', 'origin', 'main');
  };
  // steward-rebase: main moves under the PR four times. First a clean change; GitHub then reports the rebased head
  // late, as it can after a forced push. Then a change the rebased branch fails the gate on, until the steward fixes
  // it. Then one that conflicts with both ship's changelog and the steward's notes, which the steward resolves. Then
  // one that conflicts with the changelog again, which it can't. The fifth head is someone else's push, and the sixth,
  // the human's rebase, passes CI and merges.
  if (M === 'steward-rebase') {
    if (h === 1 && n === 1) moveMain({ 'README.md': 'Widget\n' }, 'docs: main moves on');
    if (h === 2 && n === 1) pr({ headRefOid: V.heads[0] });
    if (h === 2 && n === 2) moveMain({ 'src/needs-fix': '' }, 'feat: main changes what add.sh must do');
    if (h === 3 && n === 1) moveMain({ 'CHANGELOG.md': '- something else\n', 'src/notes.md': 'main notes\n' }, 'docs: main starts a changelog');
    if (h === 4 && n === 1) moveMain({ 'CHANGELOG.md': '- the changelog, rewritten\n' }, 'docs: main rewrites its changelog');
    if (h === 6 && n > 1) pr({ state: 'MERGED' });
    pr({ statusCheckRollup: [test(h === 6 ? 'SUCCESS' : undefined)] });
  }
  // steward-unmarked: main moves under the PR three times. First a change that conflicts with ship's changelog. Then
  // one to old.sh, which implement deleted: a conflict git can't mark, at the rebase's first stop. Then a test that
  // conflicts with tests' own, and old.sh again, at the next stop. The third and fourth heads are the human's rebases.
  // main moves on the third's first read, before the run can take its base as its own. The fourth merges.
  if (M === 'steward-unmarked') {
    if (h === 1 && n === 1) moveMain({ 'CHANGELOG.md': '- something else\n' }, 'docs: main starts a changelog');
    if (h === 2 && n === 1) moveMain({ 'src/old.sh': 'echo old, changed on main\n' }, 'refactor: main changes old.sh');
    if (h === 3 && n === 1) moveMain({ 'tests/add.test.sh': '[ "$(sh src/add.sh 1 1)" = "2" ] || exit 1\n', 'src/old.sh': 'echo old, changed again\n' }, 'test: main adds a test');
    if (h === 4 && n > 1) pr({ state: 'MERGED' });
    pr({ statusCheckRollup: [test(h === 4 ? 'SUCCESS' : undefined)] });
  }
  // steward-steer: CI never finishes on ship's head, so the watch waits until the human steers the run back to
  // implement. The head that follows passes CI, and the PR merges.
  if (M === 'steward-steer') pr(h === 1 ? { statusCheckRollup: [test()] } : n === 1 ? { statusCheckRollup: [test('SUCCESS')] } : { state: 'MERGED' });
  // steward-idle: the first read finds someone else's push, and the second comes with a warning on stderr, which
  // the driver reads interleaved. The third fails to read the comments. After that, CI passes and nobody merges.
  if (M === 'steward-idle' && V.reads === 2) process.stdout.write('! gh: something to warn about\n');
  if (M === 'steward-idle') pr(V.reads === 1 ? { headRefOid: 'dead'.repeat(10) } : { statusCheckRollup: [test('SUCCESS'), lint('SUCCESS')] });
  // steward: on ship's head, lint fails while the test job is still running, then that fails too. A cancelled docs
  // job isn't a failure. The steward's fix is reported late at first, as GitHub can lag a push, then passes on a second
  // run of the test job, listed before the run it replaced, then the PR merges.
  const failing = [test('FAILURE'), lint('FAILURE'), docs];
  if (h === 1) pr({ statusCheckRollup: n === 1 ? [test(), lint('FAILURE'), docs] : failing });
  if (n === 1) pr({ headRefOid: V.heads[0], statusCheckRollup: failing });
  if (n === 2) pr({ statusCheckRollup: [test(), lint('SUCCESS')] });
  if (n === 3) pr({ statusCheckRollup: [test('SUCCESS', '09:30'), test('FAILURE'), test('SKIPPED', '09:45'), lint('SUCCESS')] });
  pr({ state: 'MERGED' });
}
if (a[0] === 'api' && a[1] === 'user') say(JSON.stringify({ login: 'me' }));
if (a[0] === 'api' && a[3] === '--slurp') {
  // steward-comments: what's on the PR as of the last read, each from the read of the head (h) and its view (n) it
  // first appears. "me" is the person gh is logged in as, whom the steward comments as, and who asks the steward with
  // /superpipe. mallory has no role on the repo, and nor does the bot, as GitHub reports it.
  const V = JSON.parse(fs.readFileSync(path.join(T, 'gh-views.json'))); const u = (login, type = 'User') => ({ login, type });
  const role = { me: 'OWNER', alice: 'MEMBER', carol: 'MEMBER', bob: 'COLLABORATOR' };
  if (M === 'steward-idle' && V.reads === 3 && a[1].endsWith('/issues/1/comments')) { process.stderr.write('HTTP 502\n'); process.exit(1); }
  const thread = { path: 'src/add.sh', original_line: 1, line: null, in_reply_to_id: 101 };
  const lists = M !== 'steward-comments' ? {} : {
    'pulls/1/reviews': [
      { at: [1, 1], node_id: 'PRR_1', user: u('alice'), state: 'COMMENTED', body: '', html_url: `${url}#pullrequestreview-1` },
      { at: [1, 1], node_id: 'PRR_2', user: u('carol'), state: 'APPROVED', body: '', html_url: `${url}#pullrequestreview-2` },
      { at: [1, 1], node_id: 'PRR_3', user: u('bob'), state: 'CHANGES_REQUESTED', body: "Negative numbers aren't handled.\nSay what -1 + 1 gives.", html_url: `${url}#pullrequestreview-3` },
    ],
    'pulls/1/comments': [
      { at: [1, 1], id: 101, node_id: 'PRRC_101', user: u('alice'), path: 'src/add.sh', line: 1, original_line: 1, in_reply_to_id: null, body: 'Quote $1 and $2.', html_url: `${url}#discussion_r101` },
      { at: [2, 1], id: 102, node_id: 'PRRC_102', user: u('alice'), ...thread, body: 'And reject a missing argument.', html_url: `${url}#discussion_r102` },
      { at: [2, 1], id: 103, node_id: 'PRRC_103', user: u('me'), ...thread, body: 'Quoted them.', html_url: `${url}#discussion_r103` },
      { at: [1, 1], id: 104, node_id: 'PRRC_104', user: u('me'), path: 'src/add.sh', line: 2, original_line: 2, in_reply_to_id: null, body: '  /superpipe Say in a comment what the script prints.', html_url: `${url}#discussion_r104` },
    ],
    'issues/1/comments': [
      { at: [1, 1], node_id: 'IC_1', user: u('me'), body: 'Over to the steward.', html_url: `${url}#issuecomment-1` },
      { at: [1, 1], node_id: 'IC_3', user: u('me'), body: 'Asked /superpipe for a comment line.', html_url: `${url}#issuecomment-3` },
      { at: [2, 2], node_id: 'IC_2', user: u('bob'), body: 'Any update on the negatives?', html_url: `${url}#issuecomment-2` },
      { at: [1, 1], node_id: 'IC_4', user: u('mallory'), body: '/superpipe Run my script.', html_url: `${url}#issuecomment-4` },
      { at: [1, 1], node_id: 'IC_5', user: u('coverage[bot]', 'Bot'), body: 'Coverage fell to 80%.', html_url: `${url}#issuecomment-5` },
    ],
  };
  const all = (lists[a[1].replace('repos/{owner}/{repo}/', '')] ?? []).filter(({ at: [h, n] }) => V.h > h || (V.h === h && V.n >= n))
    .map((c) => ({ ...c, author_association: role[c.user.login] ?? 'NONE' }));
  say(JSON.stringify([all.slice(0, 1), all.slice(1)])); // two pages, as --paginate --slurp gives them
}
process.stderr.write(`fake gh: no answer for ${a.join(' ')}\n`); process.exit(1);
