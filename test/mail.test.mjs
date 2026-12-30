// The inbox's rows and messages, as pure functions of one run's state. No run, git or Paradev.
import assert from 'node:assert/strict';
import test from 'node:test';
import { age, digest, message, onScreen, renderList, replyArgs, wrap } from '../src/mail.ts';

const NOW = new Date('2026-12-30T12:00:00Z');
const ago = (min) => new Date(NOW.getTime() - min * 60000).toISOString();
const state = (over = {}) => JSON.stringify({
  version: 2, id: 'csv-export-202612270905', slug: 'csv-export', repo: '/Users/you/code/widget',
  current: 'spec', status: 'running', history: [{ ts: ago(120), stage: 'spec', event: 'enter', detail: 'at abc1234' }],
  ...over,
});
const D = (text, o = {}) => digest('csv-export-202612270905', text, { driverAlive: false, archived: false, now: NOW, ...o });

test('bad or old run files become unreadable rows, never throws', () => {
  for (const [text, why] of [
    ['{', /valid JSON/],
    [JSON.stringify({ version: 1 }), /another shape/],
    [JSON.stringify({ version: 2, status: 'running', history: [{ ts: ago(5) }] }), /current/],
    [JSON.stringify({ version: 2, status: 'running', current: 'spec', history: [] }), /history/],
    [JSON.stringify({ version: 2, status: 'wrecked', current: 'spec', history: [{ ts: ago(5) }] }), /wrecked/],
  ]) {
    const d = D(text);
    assert.equal(d.group, 'needs', why);
    assert.equal(d.kind, 'unreadable');
    assert.equal(d.status, 'unreadable run file');
    assert.match(d.error, why);
  }
});

test('no state.json and archived runs make no row at all', () => {
  assert.equal(digest('x-202612270905', undefined, { driverAlive: false, archived: false, now: NOW }).group, 'hidden');
  assert.equal(D(state(), { archived: true }).group, 'hidden');
});

test('the slug comes off the id, the repo off its path', () => {
  assert.equal(D(state()).slug, 'csv-export');
  assert.equal(D(state()).repo, 'widget');
  assert.equal(D(state({ repo: '' })).repo, '?');
  assert.equal(digest('shout', state(), { driverAlive: false, archived: false, now: NOW }).slug, 'shout');
});

test('every kind classifies, with its plain-English status', () => {
  const approval = (pause, current = 'approve-spec') => state({ status: 'paused', current, pause });
  const cases = [
    [approval({ kind: 'approval', message: 'go on' }), false, 'needs', 'spec-ready', 'spec ready for your approval'],
    [approval({ kind: 'approval', message: 'go on' }, 'approve-ship'), false, 'needs', 'code-ready', 'code ready for your approval'],
    [approval({ kind: 'approval', message: 'go on' }, 'approve-merge'), false, 'needs', 'code-ready', 'code ready for your approval'],
    [approval({ kind: 'approval', message: 'reviewers', pendingRevert: { target: 'spec', reason: 'the spec missed a case' } }, 'review'), false, 'needs', 'go-back', 'wants to go back to the spec'],
    [approval({ kind: 'approval', message: 'x', pendingRevert: { target: 'tests', reason: 'r' } }, 'implement'), false, 'needs', 'go-back', 'wants to go back to the tests'],
    [approval({ kind: 'approval', message: 'x', pendingRevert: { target: 'elsewhere', reason: 'r' } }), false, 'needs', 'go-back', 'wants to go back to an earlier stage'],
    [approval({ kind: 'escalation', message: 'Fable is blocked: the API shape is unclear.\nSecond line' }, 'implement'), false, 'needs', 'stuck', 'needs you: Fable is blocked: the API shape is unclear.'],
    [state({ current: 'implement', waiting: { t1: ago(10) } }), true, 'needs', 'waiting', 'waiting for you in its terminal'],
    [state({ current: 'implement', waiting: { t1: ago(10) } }), false, 'needs', 'stopped', 'stopped mid-run'],
    [state(), false, 'needs', 'stopped', 'stopped mid-run'],
    [state({ current: 'implement' }), true, 'flight', 'running', 'writing the code'],
    [state({ current: 'grill' }), true, 'flight', 'running', 'interviewing you about the brief'],
    [state({ current: 'steward' }), true, 'flight', 'running', 'tending the pull request'],
    [state({ current: 'frobnicate' }), true, 'flight', 'running', 'working'],
    [state({ status: 'done', current: 'steward' }), false, 'done', 'finished', 'finished'],
  ];
  for (const [text, alive, group, kind, status] of cases) {
    const d = D(text, { driverAlive: alive });
    assert.equal(d.group, group, `${kind} group`);
    assert.equal(d.kind, kind);
    assert.equal(d.status, status, `${kind} status`);
  }
});

test('a paused run with no message still says something', () => {
  assert.equal(D(state({ status: 'paused', pause: { kind: 'escalation' } })).status, 'needs you');
});

test('done runs older than seven days leave the inbox', () => {
  const done = (min, ts = ago(min)) => state({ status: 'done', current: 'steward', history: [{ ts, stage: 'steward', event: 'advance', detail: 'PR merged: https://github.com/acme/widget/pull/42' }] });
  assert.equal(D(done(60 * 24 * 6)).group, 'done');
  assert.equal(D(done(60 * 24 * 8)).group, 'hidden');
  // A done run whose last entry has no readable time would never age out: it leaves too.
  assert.equal(D(done(60 * 24 * 2, 'not a date')).group, 'hidden');
});

test('a stuck row redacts the ids and pids inside the pause message', () => {
  const d = D(state({ status: 'paused', pause: { kind: 'escalation', message: `Hit the cap of 40 stage runs. It's probably looping: see \`superpipe status csv-export-202612270905\`. pid 48213 drives it.` } }));
  assert.ok(!d.status.includes('csv-export-202612270905'));
  assert.ok(!d.status.includes('48213'));
});

const rows = [
  D(state({ status: 'paused', pause: { kind: 'approval', message: 'go on' } })),
  digest('newer-202612291000', state({ id: 'newer-202612291000', slug: 'newer', repo: '/Users/you/code/gadget', current: 'implement', history: [{ ts: ago(10), stage: 'implement', event: 'enter', detail: 'x' }] }), { driverAlive: true, now: NOW }),
  digest('older-202612281000', state({ id: 'older-202612281000', slug: 'older', repo: '/Users/you/code/gadget', current: 'implement', history: [{ ts: ago(600), stage: 'implement', event: 'enter', detail: 'x' }] }), { driverAlive: true, now: NOW }),
  D(state({ status: 'done', current: 'steward', history: [{ ts: ago(60 * 24 * 2), stage: 'steward', event: 'advance', detail: 'PR merged' }] })),
];

test('the list shows the groups in order, newest first, and nothing forbidden', () => {
  const frame = renderList(rows, { selected: 1, width: 100, height: 20, now: NOW });
  assert.ok(frame.indexOf('Needs you') < frame.indexOf('In flight'), 'needs before in flight');
  assert.ok(frame.indexOf('In flight') < frame.indexOf('Done'), 'in flight before done');
  assert.ok(frame.indexOf('newer') < frame.indexOf('older'), 'newest of a group first');
  assert.match(frame, /\x1b\[7m> /, 'the selected row is marked');
  for (const banned of [/[\w-]+-20\d{10}/, /pid \d/, /approve-spec|approve-ship|goto/]) assert.equal(frame.match(banned), null, String(banned));
});

test('an empty list says so', () => {
  assert.ok(renderList([], { selected: 0, width: 80, height: 20, now: NOW }).endsWith('No runs yet.'));
});

const plain = (s) => s.replaceAll(/\x1b\[[0-9;]*m/g, '');

test('a narrow screen cuts the status, never the age', () => {
  const long = D(state({ status: 'paused', pause: { kind: 'escalation', message: 'x'.repeat(90) } }));
  const frame = renderList([long], { selected: 0, width: 60, height: 10, now: NOW });
  for (const line of plain(frame).split('\n')) assert.ok(line.length <= 60, JSON.stringify(line));
  assert.ok(plain(frame).endsWith('2h'), 'the age is still there');
});

test('duplicate slugs tell apart by start date', () => {
  const dup = (id, min) => digest(id, state({ id, slug: 'dup', repo: '/r', history: [{ ts: ago(min), stage: 'spec', event: 'enter', detail: 'x' }] }), { now: NOW });
  const frame = renderList([dup('dup-202612120900', 300), dup('dup-202612290900', 30)], { selected: 0, width: 90, height: 10, now: NOW });
  assert.match(frame, /dup \(Dec 12\)/);
  assert.match(frame, /dup \(Dec 29\)/);
  assert.ok(!frame.includes('dup-202612120900'), 'the id itself stays off screen');
});

test('a long list windows to its height, keeping the selection visible', () => {
  const many = Array.from({ length: 12 }, (_, i) => digest(`r${i}-202612291000`, state({ id: `r${i}-202612291000`, slug: `r${i}`, repo: '/r', history: [{ ts: ago(i), stage: 'spec', event: 'enter', detail: 'x' }] }), { now: NOW }));
  for (const selected of [0, 11]) {
    const frame = renderList(many, { selected, width: 90, height: 5, now: NOW });
    assert.equal(frame.split('\n').length, 5);
    assert.ok(frame.includes(`r${selected} `), `row ${selected} stays visible`);
  }
});

test('messages say what to decide, in English', () => {
  const paused = (over) => D(state({
    status: 'paused',
    history: [
      { ts: ago(180), stage: 'spec', event: 'enter', detail: 'at abc1234' },
      { ts: ago(119), stage: 'spec', event: 'advance', detail: 'Wrote docs/specs/csv-export.md: three testable statements' },
      { ts: ago(118), stage: 'approve-spec', event: 'pause', detail: 'approval' },
    ],
    ...over,
  }));
  const spec = message(paused({ current: 'approve-spec', pause: { kind: 'approval', message: 'go on' } }), { width: 80, now: NOW });
  assert.match(spec.title, /csv-export — widget/);
  assert.match(spec.title, /spec ready for your approval · 1h/);
  assert.match(spec.body, /The spec is written\./);
  assert.match(spec.body, /Wrote docs\/specs\/csv-export\.md/);
  assert.match(spec.body, /r redoes the spec/);
  assert.deepEqual(spec.actions, ['approve', 'reply', 'full', 'archive']);

  const code = message(paused({ current: 'approve-ship', pause: { kind: 'approval', message: 'go on' } }), { width: 80, now: NOW });
  assert.match(code.body, /force-pushes and comments as you until the pull\s+request closes/);
  assert.deepEqual(code.actions, ['approve', 'reply', 'full', 'archive']);

  const back = message(paused({ current: 'review', pause: { kind: 'approval', message: 'reviewers', pendingRevert: { target: 'spec', reason: 'the spec missed a case' } } }), { width: 80, now: NOW });
  assert.match(back.body, /back to the spec\./);
  assert.match(back.body, /the spec missed a case/);
  assert.match(back.body, /a lets it\. r sends the run somewhere else instead\./);

  const stuck = message(paused({ current: 'implement', pause: { kind: 'escalation', message: 'Fable is blocked: the API shape is unclear.\nSecond line' } }), { width: 80, now: NOW });
  assert.match(stuck.body, /Second line/);
  assert.match(stuck.body, /An empty answer retries the run\./);
  assert.deepEqual(stuck.actions, ['reply', 'full', 'archive']);

  const stopped = message(D(state({ status: 'running' })), { width: 80, now: NOW });
  assert.match(stopped.body, /It stopped during writing the spec\./);
  assert.match(stopped.body, /r resumes it, with your reply as its note\./);
  assert.equal(stopped.body.match(/approve-spec|approve-ship|goto/), null);

  const running = message(D(state({ current: 'implement' }), { driverAlive: true }), { width: 80, now: NOW });
  assert.match(running.body, /It's writing the code, driven in the background\./);
  assert.match(running.body, /r steers it: plan, tests or code\./);

  const wait = message(D(state({ current: 'grill', waiting: { t1: ago(4) } }), { driverAlive: true }), { width: 80, now: NOW, label: 'claude:sonnet' });
  assert.match(wait.body, /claude:sonnet is waiting for you in its terminal\./);
  assert.match(wait.body, /o opens the csv-export workspace in Paradev/);
  assert.deepEqual(wait.actions, ['open', 'full', 'archive']);
  const anon = message(D(state({ current: 'grill', waiting: { t1: ago(4) } }), { driverAlive: true }), { width: 80, now: NOW });
  assert.match(anon.body, /An agent is waiting for you in its terminal\./);

  const done = message(D(state({ status: 'done', current: 'steward', history: [{ ts: ago(60), stage: 'steward', event: 'advance', detail: 'PR merged: https://github.com/acme/widget/pull/42' }] })), { width: 80, now: NOW });
  assert.match(done.body, /PR merged: https:\/\/github\.com\/acme\/widget\/pull\/42/);
  assert.deepEqual(done.actions, ['full', 'archive']);

  const bad = message(D('{'), { width: 80, now: NOW });
  assert.match(bad.body, /valid JSON/);
  assert.deepEqual(bad.actions, ['full', 'archive']);
});

test('a message redacts what its source text carries', () => {
  const m = message(D(state({ status: 'paused', pause: { kind: 'escalation', message: `Hit the cap of 40 stage runs: see \`superpipe status csv-export-202612270905\` (pid 48213).` } })), { width: 80, now: NOW });
  assert.ok(!m.body.includes('csv-export-202612270905'));
  assert.ok(!m.body.includes('48213'));
  assert.match(m.body, /superpipe status csv-export/);
});

test('onScreen keeps ids, pids and the driver console chrome off the screen', () => {
  const t = onScreen('Hit the cap of 40 stage runs. It\'s probably looping: see `superpipe status csv-export-202612270905`.\n[shout:approve-ship] PAUSED (approval): go on\nthe driver (pid 48213) stopped', 'csv-export-202612270905', 'csv-export');
  assert.ok(!t.includes('csv-export-202612270905'));
  assert.match(t, /superpipe status csv-export/);
  assert.match(t, /PAUSED \(approval\): go on/, 'the bracket chrome is gone');
  assert.match(t, /pid …/);
  assert.ok(!t.includes('48213'));
});

test('replies run resume and steer, as settled', () => {
  const A = (kind, picked, note) => replyArgs({ id: 'csv-export-202612270905', kind }, picked, note);
  const id = 'csv-export-202612270905';
  assert.deepEqual(A('spec-ready', undefined, 'Leave out archived reports.'), ['resume', id, '--goto', 'spec', '--note', 'Leave out archived reports.']);
  assert.deepEqual(A('spec-ready', undefined, ''), ['resume', id, '--goto', 'spec']);
  assert.deepEqual(A('code-ready', 'tests', 'n'), ['resume', id, '--goto', 'tests', '--note', 'n']);
  assert.deepEqual(A('go-back', 'implement', undefined), ['resume', id, '--goto', 'implement']);
  assert.deepEqual(A('go-back', undefined, 'n'), [], 'a stage must be picked first');
  assert.deepEqual(A('stuck', undefined, 'Negatives are an error.'), ['resume', id, '--note', 'Negatives are an error.']);
  assert.deepEqual(A('stuck', undefined, '  '), ['resume', id]);
  assert.deepEqual(A('stopped', undefined, 'note'), ['resume', id, '--note', 'note']);
  assert.deepEqual(A('stopped', undefined, undefined), ['resume', id]);
  assert.deepEqual(A('running', 'spec', 'steer it'), ['steer', id, '--to', 'spec', '--note', 'steer it']);
  assert.deepEqual(A('running', 'implement', undefined), ['steer', id, '--to', 'implement']);
  assert.deepEqual(A('running', undefined, 'x'), [], 'a stage must be picked first');
});

test('ages', () => {
  assert.equal(age(ago(0.5), NOW), 'now');
  assert.equal(age(ago(1), NOW), '1m');
  assert.equal(age(ago(59), NOW), '59m');
  assert.equal(age(ago(60), NOW), '1h');
  assert.equal(age(ago(23 * 60), NOW), '23h');
  assert.equal(age(ago(24 * 60), NOW), '1d');
  assert.equal(age(ago(6 * 24 * 60), NOW), '6d');
  assert.equal(age('', NOW), '');
});

test('a torn history renders, in English, without crashing', () => {
  const d = D(state({ history: [
    { stage: 'implement', event: 'goto', detail: 'the human sent the run here' },
    { ts: ago(120), stage: 'approve-spec', event: 'pause', detail: 'approval' },
  ] }));
  const m = message(d, { width: 80, now: NOW });
  assert.ok(!m.body.includes('undefined'));
  assert.match(m.body, /\d\d-\d\d \d\d:\d\d/, 'the timestamp loses its T');
  assert.match(m.body, /moved: the human sent the run here/, 'the goto event becomes English');
  assert.match(m.body, /approval pause: approval/);
});

test('wrap keeps paragraphs and breaks on spaces', () => {
  assert.equal(wrap('aaa bbb ccc', 7), 'aaa bbb\nccc');
  assert.equal(wrap('one\ntwo', 10), 'one\ntwo');
  assert.equal(wrap('', 10), '');
  assert.equal(wrap('x'.repeat(12), 7), 'x'.repeat(12));
});
