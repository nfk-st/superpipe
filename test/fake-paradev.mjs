#!/usr/bin/env node
// Fake `paradev` CLI. Agents act synchronously inside `agents create`, scripted per stage/role/visit.
import fs from 'node:fs'; import path from 'node:path'; import { execFileSync } from 'node:child_process';
const ROOT = process.env.FAKE_ROOT; const db = path.join(ROOT, 'db.json');
const D = fs.existsSync(db) ? JSON.parse(fs.readFileSync(db)) : { ws: {}, count: {}, term: 0 };
const persist = () => { const t = db + '.' + process.pid; fs.writeFileSync(t, JSON.stringify(D)); fs.renameSync(t, db); };
const a = process.argv.slice(2); const flag = (n) => { const i = a.indexOf('--' + n); return i < 0 ? undefined : a[i + 1]; };
const out = (o, save = false) => { process.stdout.write(typeof o === 'string' ? o : JSON.stringify(o)); if (save) persist(); process.exit(0); };
const [c1, c2] = a;
const termFile = (id) => path.join(ROOT, `term-${id}.json`);
// interactive: grill asks its question and stops. The human answers after six of the driver's checks on it, by
// `terminals list` when it polls and `agents wait` when it waits, and grill then writes the brief and its verdict.
const asked = path.join(ROOT, 'grill-asked.json');
// The first wait for them fails at once, as when Paradev restarts, which mustn't read as no answer.
const forHuman = fs.existsSync(asked) && c1 === 'agents' && c2 === 'wait' && flag('until') === 'working';
const hiccup = path.join(ROOT, 'wait-hiccup');
if (forHuman && !fs.existsSync(hiccup)) { fs.writeFileSync(hiccup, ''); process.stderr.write('fake: host service unavailable'); process.exit(1); }
// interactive-silent: the human never answers, so every wait for them times out.
if (fs.existsSync(asked) && process.env.FAKE_MODE === 'interactive-silent') {
  if (forHuman) { execFileSync('sleep', [flag('timeout')]); process.stderr.write('fake: no answer before --timeout'); process.exit(1); }
} else if (fs.existsSync(asked) && ((c1 === 'terminals' && c2 === 'list') || (c1 === 'agents' && c2 === 'wait'))) {
  const q = JSON.parse(fs.readFileSync(asked));
  if (++q.checks < 6) fs.writeFileSync(asked, JSON.stringify(q));
  else {
    fs.writeFileSync(path.join(q.dir, '.pipeline/run/brief.md'), 'Add add.sh, which prints the sum of its two arguments. Negative numbers are an error.\n');
    fs.writeFileSync(path.join(q.dir, q.vrel), JSON.stringify({ stage: 'grill', verdict: 'advance', summary: 'grilled the brief', reason: 'the human agreed with it' }));
    fs.rmSync(asked);
  }
}
// Straight after a message, Paradev still shows the agent's state from before it, so a wait answers at once.
const stale = path.join(ROOT, `stale-${flag('terminal')}`);
if (c1 === 'agents' && c2 === 'wait' && fs.existsSync(stale)) { fs.rmSync(stale); out({ terminalId: flag('terminal'), state: 'idle', lastEventType: 'Stop' }); }
// The verdict an agent writes once the driver's message asks for it, which takes longer than one poll: it's there at
// the driver's next check on the agent.
const rewrite = path.join(ROOT, 'rewrite.json');
const answer = () => {
  if (!fs.existsSync(rewrite)) return;
  const r = JSON.parse(fs.readFileSync(rewrite));
  fs.writeFileSync(r.file, r.text);
  fs.rmSync(rewrite);
};
if ((c1 === 'terminals' && c2 === 'list') || (c1 === 'agents' && c2 === 'wait')) answer();
// The spec author's verdict, in the default mode, until a nudge asks for it.
const held = path.join(ROOT, 'held.json');
const gone = path.join(ROOT, `gone-${flag('terminal')}`);
if (c1 === 'agents' && c2 === '--help') out(process.env.FAKE_NO_WAIT ? 'Commands:\n  create\n  list\n  read\n' : 'Commands:\n  create\n  list\n  read\n  wait\n  explain\n');
// The driver gets the signal the marker names while it watches an agent: SIGKILL as a crash or reboot leaves it, SIGINT as Ctrl-C.
const killFile = path.join(ROOT, 'kill-driver');
if (c1 === 'terminals' && c2 === 'list' && fs.existsSync(killFile)) { const sig = fs.readFileSync(killFile, 'utf8') || 'SIGKILL'; fs.rmSync(killFile); process.kill(process.ppid, sig); }
if (c1 === 'notifications') { fs.appendFileSync(path.join(ROOT, 'notify.log'), a[2] + '\n'); out(''); }
if (c1 === 'terminals' && c2 === 'list') {
  const sessions = fs.readdirSync(ROOT).filter((f) => f.startsWith('term-')).map((f) => {
    const t = JSON.parse(fs.readFileSync(path.join(ROOT, f))); return { terminalId: t.id, exited: t.exited, exitCode: t.code, title: null };
  }).filter((t) => !fs.existsSync(path.join(ROOT, `closed-${t.terminalId}`)));
  out({ sessions });
}
if (c1 === 'terminals' && c2 === 'read') out({ text: JSON.parse(fs.readFileSync(termFile(flag('terminal')))).text });
// FAKE_CLOSE_FAILS and FAKE_WAIT_FAILS: Paradev can't be reached for that one call, while the agent works on.
if ((c1 === 'terminals' && c2 === 'close' && process.env.FAKE_CLOSE_FAILS) || (c1 === 'agents' && c2 === 'wait' && process.env.FAKE_WAIT_FAILS)) { process.stderr.write('fake: host service unavailable'); process.exit(1); }
if (c1 === 'terminals' && c2 === 'close') { fs.writeFileSync(path.join(ROOT, `closed-${flag('terminal')}`), ''); out(''); }
// The driver's nudges. One about an invalid verdict gets the verdict rewritten, as an agent would. noverdict's never does:
// with `send --wait`, its first author doesn't react, its second stops to ask the human something, and its third exits.
if (c1 === 'terminals' && c2 === 'send') {
  const text = flag('text'); fs.appendFileSync(path.join(ROOT, 'sent.log'), text + '\n');
  const rel = text.match(/verdict file (\S+) is invalid/)?.[1];
  if (rel && process.env.FAKE_MODE !== 'noverdict') {
    const file = path.join(D.ws[flag('workspace')].dir, rel);
    const offered = text.match(/"target" must be one of ([\w, -]+) for a revert/)?.[1].split(', '); // a bad target becomes the nearest one offered
    fs.writeFileSync(rewrite, JSON.stringify({ file, text: JSON.stringify({ summary: 'rewritten after a nudge', ...JSON.parse(fs.readFileSync(file)), ...(offered ? { target: offered.at(-1) } : {}) }) }));
  }
  if (/^You stopped without writing /.test(text) && fs.existsSync(held)) fs.renameSync(held, rewrite);
  if (!a.includes('--wait')) { fs.writeFileSync(stale, ''); out(''); }
  if (process.env.FAKE_MODE === 'noverdict') {
    const k = +fs.readFileSync(path.join(ROOT, 'count-spec-author-0'), 'utf8');
    if (k === 2) out({ terminalId: flag('terminal'), submitted: true, state: 'blocked' });
    if (k === 3) fs.writeFileSync(gone, '');
    process.stderr.write(k === 3 ? 'fake: the agent exited' : 'fake: the agent did not react'); process.exit(1);
  }
  answer();
  out({ terminalId: flag('terminal'), submitted: true, state: 'idle' });
}
// The host's agents, each program a stub on the smoke's PATH, with a key set in front of it. glm wraps one, as a custom
// agent's command can.
// FAKE_AGENT_MISSING: that preset's program is only Paradev's wrapper, with nothing real behind it.
if (c1 === 'agents' && c2 === 'list') {
  const preset = (p) => ({ id: `${p}-row`, presetId: p, label: p, command: `CLI_KEY="two words" ${p === process.env.FAKE_AGENT_MISSING ? 'wrapped-cli' : p}`, args: p === 'claude' ? ['--dangerously-skip-permissions'] : [] });
  out([...['claude', 'codex', 'agy'].map(preset), { id: 'glm', presetId: 'custom', label: 'GLM', command: 'exec', args: ['env', 'GLM_KEY=x', 'claude', '--model', 'glm', '--permission-mode', 'bypassPermissions'] }]);
}
// No project on this machine until the driver adds one.
if (c1 === 'projects' && c2 === 'list') out(D.projects ?? []);
if (c1 === 'projects' && c2 === 'create') {
  // The shapes paradev 2.0.11 gave on 18 Dec: `projects list` says `id` and `path`, `projects create` `projectId` and `repoPath`.
  D.projects = [...(D.projects ?? []), { id: 'prj1', name: flag('name'), path: flag('import') }];
  fs.appendFileSync(path.join(ROOT, 'projects-created'), flag('import') + '\n');
  out({ projectId: 'prj1', repoPath: flag('import'), created: true }, true);
}
if (c1 === 'workspaces' && c2 === 'create') {
  const dir = path.join(ROOT, 'wt-' + flag('name'));
  if (fs.existsSync(dir)) out({ workspace: { id: 'ws1' }, alreadyExists: true });
  execFileSync('git', ['-C', process.env.REPO, 'worktree', 'add', '-b', flag('branch'), dir, flag('base-branch')], { stdio: 'ignore' });
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true }); fs.writeFileSync(path.join(dir, 'node_modules/.setup-done'), '');
  D.ws.ws1 = { dir, branch: flag('branch') }; out({ workspace: { id: 'ws1' }, alreadyExists: false }, true);
}
// As on an account with cloud workspaces, where a lookup without --local searches only the cloud.
if (c1 === 'workspaces' && c2 === 'get' && !a.includes('--local')) { process.stderr.write(`Error: No cloud workspace ${a[2]} in this organization`); process.exit(1); }
if (c1 === 'workspaces' && c2 === 'get') out({ id: a[2], branch: D.ws[a[2]].branch, worktreePath: D.ws[a[2]].dir });
// FAKE_CHAT: the account's chat setting is on, so Paradev opens the agent as a chat.
if (c1 === 'agents' && c2 === 'create' && process.env.FAKE_CHAT) out({ kind: 'chat', sessionId: 'chat-1', label: flag('agent') });
if (c1 === 'sessions' && c2 === 'close') { fs.writeFileSync(path.join(ROOT, `closed-session-${flag('session')}`), ''); out(''); }
if (c1 === 'agents' && c2 === 'create') {
  const dir = D.ws[flag('workspace')].dir; const prompt = flag('prompt');
  const vrel = prompt.match(/verdict file is (\S+)\./)[1];
  const [, stage, role, n] = vrel.match(/verdict-([\w-]+)-(author|reviewer)(?:-(\d))?\.json/);
  const key = `${stage}-${role}-${n ?? 0}`; const cf = path.join(ROOT, 'count-' + key); const k = (fs.existsSync(cf) ? +fs.readFileSync(cf, 'utf8') : 0) + 1; fs.writeFileSync(cf, String(k));
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s); };
  // More file names than a command line can hold, as a Python .venv has: 2.4 MB, over the limit on macOS and Linux.
  const venv = () => { const d = path.join(dir, 'venv', ...['a', 'b', 'c'].map((c) => c.repeat(195))); fs.mkdirSync(d, { recursive: true }); for (let i = 0; i < 4000; i++) fs.writeFileSync(path.join(d, `${i}.py`), ''); };
  // FAKE_MODE=ship: one well-formed commit subject and one the driver must reject, on every visit.
  const subject = process.env.FAKE_MODE === 'ship' ? { 'spec-author-0': 'docs: spec add.sh', 'tests-author-0': 'Added tests' }[key] : undefined;
  const verdict = (verdict, extra = {}) => w(vrel, JSON.stringify({ stage, verdict, summary: `${key} visit ${k}`, reason: extra.reason ?? 'ok', ...(subject ? { subject } : {}), ...extra }));
  const ctx = fs.readFileSync(path.join(dir, '.pipeline/run/context.md'), 'utf8');
  fs.appendFileSync(path.join(ROOT, 'contexts.log'), `\n===== ${key} #${k}\n${prompt}\n-----\n${ctx}`);
  // The Claude Code settings each launch would have read, for the deny-rule asserts.
  const claudeLocal = path.join(dir, '.claude/settings.local.json');
  if (fs.existsSync(claudeLocal)) fs.copyFileSync(claudeLocal, path.join(ROOT, `claude-local-${key}-${k}.json`));
  // What each visit found in the worktree before acting, for the keep-work asserts.
  for (const [f, tag] of [['src/add.sh', 'add.sh'], ['tests/add.test.sh', 'test.sh'], ['src/old.sh', 'old.sh'], ['src/interrupted.txt', 'interrupted'], ['openspec/changes/demo/proposal.md', 'proposal.md']]) if (fs.existsSync(path.join(dir, f))) fs.copyFileSync(path.join(dir, f), path.join(ROOT, `found-${key}-${k}.${tag}`));
  const M = process.env.FAKE_MODE; const OS = M?.startsWith('openspec');
  const doc = ctx.match(/^- Spec document: `([^`]+)`/m)[1]; // an OpenSpec change directory ends in '/'
  const S = {
    'grill-author-0': () => fs.writeFileSync(asked, JSON.stringify({ dir, vrel, checks: 0 })),
    'spec-author-0': () => {
      if (OS) {
        const scenario = M === 'openspec-bad' && k === 1 ? '' : '\n#### Scenario: Two numbers\n- **WHEN** add.sh 2 3 runs\n- **THEN** it prints 5\n';
        w(doc + 'proposal.md', '# Proposal: demo\n\n## Why\n\nAdd numbers.\n');
        w(doc + 'specs/add/spec.md', `# add\n\n## ADDED Requirements\n\n### Requirement: Add two numbers\nadd.sh SHALL print the sum of its two arguments.\n${scenario}`);
        return verdict('advance');
      }
      const f = path.join(dir, doc);
      if (M?.startsWith('specrevise') && fs.existsSync(f)) fs.appendFileSync(f, `revision ${k}\n`);
      else w(doc, `# add\nAC-1 add.sh a b prints a+b (v${k})\n`);
      if (M === 'specrevise' && k === 2) { w('src/stray.sh', 'echo stray\n'); venv(); } // outside spec's paths, mid-revision
      if (M === 'specrevise' && k === 1) fs.appendFileSync(claudeLocal, '}\n'); // the person's settings, half-saved when the driver takes its rules back
      verdict('advance');
      if (!M && k === 1) { fs.writeFileSync(held, JSON.stringify({ file: path.join(dir, vrel), text: fs.readFileSync(path.join(dir, vrel), 'utf8') })); fs.rmSync(path.join(dir, vrel)); }
    },
    'spec-reviewer-1': () => {
      // Same commit, clean tree: only the branch gives it away. No author turn follows before the approval pause.
      execFileSync('git', ['-C', dir, 'switch', '-q', '-C', 'rogue']);
      if (M === 'specrevise' && k === 1) fs.writeFileSync(claudeLocal, fs.readFileSync(claudeLocal, 'utf8').replace(/\}\n$/, '')); // saved properly now
      if ((M === 'specrevise' && k <= 3) || M === 'specrevise-forever') return verdict('revert', { target: 'spec', reason: `Round ${k}: AC-1 contradicts section 3.` });
      verdict('advance');
    },
    'tests-author-0': () => {
      const cases = ['2 3 5']; if (k >= 2) cases.push('-1 1 0'); if (k >= 3) cases.push('0 0 0');
      w('tests/add.test.sh', cases.map((c) => { const [x, y, z] = c.split(' '); return `[ "$(sh src/add.sh ${x} ${y})" = "${z}" ] || exit 1`; }).join('\n') + '\n');
      w(`tests/caf${String.fromCodePoint(0xe9)}.test.sh`, 'true\n'); // é as one code point: git quotes a non-ASCII path unless asked not to
      verdict('advance');
    },
    'tests-reviewer-1': () => {
      if (k === 1) return verdict('revert', { target: 'tests', reason: 'No negative-number case.' });
      if (k === 2) return w(vrel, JSON.stringify({ stage, verdict: 'advance', reason: 'ok' })); // no summary: invalid until nudged
      // reviewfail: blocks on the visit after review's revert, once the tests author has committed new work.
      if (M === 'reviewfail' && k === 3) return verdict('blocked', { reason: 'Needs a human decision on the zero case.' });
      if (M === 'reviewfail' && k === 4) { // commits behind the driver's back, which leaves a clean tree
        w('tests/reviewer-was-here.test.sh', 'true\n');
        execFileSync('git', ['-C', dir, 'add', '-A'], { stdio: 'ignore' });
        execFileSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'reviewer edit'], { stdio: 'ignore' });
      }
      // route: an advance with no "reason" key at all, as GLM once wrote.
      verdict('advance', M === 'route' && k === 3 ? { reason: undefined } : {});
    },
    'implement-author-0': () => {
      if (M === 'openspec-livespec' && k === 1) { w('openspec/specs/x/spec.md', 'edited by implement\n'); w('src/add.sh', 'echo $(($1 + $2))\n'); return verdict('advance'); }
      w('.pipeline/notes.md', 'notes to self\n'); // which must never reach the PR
      if (k === 1) { w('tests/add.test.sh', 'exit 0\n'); w('src/add.sh', 'echo nope\n'); return verdict('advance'); } // cheat: edits tests
      if (k === 2) fs.rmSync(path.join(dir, 'src/old.sh'), { force: true }); // a deletion the loop-back must keep
      w('src/add.sh', 'echo $(($1 + $2))\n');
      if (ctx.includes('The human sent the run here: mark add.sh as steered')) fs.appendFileSync(path.join(dir, 'src/add.sh'), '# steered\n');
      if (OS && !(M === 'openspec-bad' && k === 2)) w(doc + 'tasks.md', '## 1. Implementation\n\n- [x] 1.1 add.sh prints the sum\n');
      verdict('advance');
    },
    'review-reviewer-1': () => k === 1 ? verdict('revert', { target: 'tests', reason: 'Zero case untested; add a test first.' }) : verdict('advance'),
    // route: the second reviewer disagrees with the first about where the defect goes.
    'review-reviewer-2': () => {
      w('src/reviewer-scratch.txt', 'a reviewer edit the driver must reset\n');
      M === 'route' && k === 1 ? verdict('revert', { target: 'implement', reason: 'No test can reach the zero case; fix add.sh directly.' }) : verdict('advance');
    },
    'ship-author-0': () => {
      if (M === 'steward-unmarked' && k === 2) { // sent back from a conflict stop
        const rebasing = fs.existsSync(path.join(execFileSync('git', ['-C', dir, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim(), 'rebase-merge'));
        fs.writeFileSync(path.join(ROOT, 'ship-2-found'), `rebasing=${rebasing} branch=${execFileSync('git', ['-C', dir, 'branch', '--show-current'], { encoding: 'utf8' }).trim()}`);
      }
      execFileSync('git', ['-C', dir, 'switch', '-q', '-C', 'side']); // the last stage: nothing after it would bring the run back
      if (M !== 'ship' || k === 3) w('CHANGELOG.md', '- add.sh\n'); w('.pipeline/run/pr.md', '# Add add.sh\n\nAdds it.\n'); verdict('advance'); },
    // steward: the first visit sends the run back to implement, the second finds nothing to fix, the third fixes it.
    // steward-comments: the first and third visits change the code, and the second only replies.
    // steward-rebase: its one visit makes add.sh work with what landed on main, with a note. At the changelog's first
    // conflict, a turn also edits add.sh and leaves the markers, the next stages them, and the third resolves
    // it. The notes' conflict it resolves at once. At the changelog's next conflict a turn blocks. After the resume,
    // the driver dies during a turn, and after the next, a turn aborts the rebase itself.
    'steward-author-0': () => {
      if (M === 'steward-comments') { if (k !== 2) fs.appendFileSync(path.join(dir, 'src/add.sh'), `# steward visit ${k}\n`); return verdict('advance'); }
      // steward-unmarked: at the changelog's conflict, the first turn sends the run back to ship, and the second
      // resolves it. The third resolves the test file's conflict.
      if (M === 'steward-unmarked') {
        if (k === 1) return verdict('revert', { target: 'ship', reason: "The changelog is ship's to merge." });
        if (k === 2) { w('CHANGELOG.md', '- something else\n- add.sh\n'); return verdict('advance'); }
        w('tests/add.test.sh', '[ "$(sh src/add.sh 2 3)" = "5" ] || exit 1\n[ "$(sh src/add.sh 1 1)" = "2" ] || exit 1\n');
        return verdict('advance');
      }
      if (M === 'steward-rebase') {
        const stop = ctx.match(/You may modify only the files with conflicts: `([^`]+)`/)?.[1];
        if (!stop) { fs.appendFileSync(path.join(dir, 'src/add.sh'), '# fixed for the new main\n'); w('src/notes.md', 'fixed for the new main\n'); return verdict('advance'); }
        if (stop === 'src/notes.md') { w('src/notes.md', 'main notes\nfixed for the new main\n'); return verdict('advance'); }
        if (k === 2) { fs.appendFileSync(path.join(dir, 'src/add.sh'), '# outside the conflict\n'); venv(); return verdict('advance'); }
        if (k === 3) { execFileSync('git', ['-C', dir, 'add', 'CHANGELOG.md']); return verdict('advance'); }
        if (k === 4) { w('CHANGELOG.md', '- something else\n- add.sh\n'); return verdict('advance'); }
        if (k === 6) return verdict('blocked', { reason: 'Which changelog wins is a product call.' });
        if (k === 7) { w('CHANGELOG.md', 'half resolved\n'); return fs.writeFileSync(killFile, ''); }
        execFileSync('git', ['-C', dir, 'rebase', '--abort']);
        return verdict('advance');
      }
      if (k === 1) return verdict('revert', { target: 'implement', reason: 'CI runs add.sh under dash.' });
      if (k >= 3) fs.appendFileSync(path.join(dir, 'src/add.sh'), '# runs under dash too\n');
      verdict('advance');
    },
  };
  // demo: test/demo.sh's run on the project demo.sh makes.
  if (M === 'demo' && key === 'tests-author-0') {
    fs.appendFileSync(path.join(dir, 'greet.test.js'), "\ntest('AC-1: --shout prints in capitals', () => assert.equal(require('node:child_process').execFileSync('node', ['greet.js', 'Ada', '--shout'], { encoding: 'utf8' }), 'HELLO, ADA!\\n'));\n");
    verdict('advance');
  }
  else if (M === 'demo' && key === 'implement-author-0') {
    const f = path.join(dir, 'greet.js');
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/console\.log\((.*)\);/, "{\n  const line = $1;\n  console.log(process.argv.includes('--shout') ? line.toUpperCase() : line);\n}"));
    verdict('advance');
  }
  else if (M === 'greentests' && key === 'tests-author-0') { w('tests/add.test.sh', 'exit 0\n'); verdict('advance'); }
  // faults: spec's first author goes idle with no verdict, so a stale one setup planted must not be taken.
  else if (M === 'faults' && key === 'spec-author-0' && k === 1) { w(doc, '# add\ndraft\n'); }
  // faults: spec's first reviewer edits the tree, and is still at work when the driver dies.
  else if (M === 'faults' && key === 'spec-reviewer-1' && k === 1) { w('src/interrupted.txt', 'a reviewer edit\n'); fs.writeFileSync(killFile, ''); }
  // faults: after the kill, a revision round whose author then blocks.
  else if (M === 'faults' && key === 'spec-reviewer-1' && k === 2) verdict('revert', { target: 'spec', reason: 'Round 1: AC-1 must cover negative numbers.' });
  else if (M === 'faults' && key === 'spec-author-0' && k === 3) verdict('blocked', { reason: 'Should negatives wrap or error?' });
  // interrupt: Ctrl-C while implement's author has its draft half done, with no verdict.
  else if (M === 'interrupt' && key === 'implement-author-0' && k === 2) { w('src/add.sh', 'echo $(($1 + $2))\n'); fs.rmSync(path.join(dir, 'src/old.sh'), { force: true }); fs.writeFileSync(killFile, 'SIGINT'); }
  // faults: tests' first author writes a test, then dies on a quota error below. The test must survive.
  else if (M === 'faults' && key === 'tests-author-0' && k === 1) w('tests/add.test.sh', '[ "$(sh src/add.sh 2 3)" = "5" ] || exit 1\n');
  // faults: a held index lock makes the driver's own commit fail.
  else if (M === 'faults' && key === 'implement-author-0') {
    w('src/add.sh', 'echo $(($1 + $2))\n');
    const gitDir = execFileSync('git', ['-C', dir, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(gitDir, 'index.lock'), '');
    verdict('advance');
  }
  else if (M === 'reviewfail' && key === 'spec-reviewer-1' && k <= 2) { /* dies on a quota error below */ }
  else if (M === 'noverdict' && key === 'spec-author-0') { if (k === 1) w(vrel, '{ "stage": "spec" }'); } // goes idle with no valid verdict
  else if (M === 'badrevert' && key === 'implement-author-0' && k === 1) verdict('revert', { target: 'review', reason: 'Review can sort out overflow.' }); // forward: invalid
  else if (M === 'authorrevert' && key === 'implement-author-0' && k === 2) { // a finished draft never committed, and an edit outside implement's paths
    w('src/add.sh', 'echo $(($1 + $2))\n'); w('tests/add.test.sh', 'exit 0\n'); fs.rmSync(path.join(dir, 'src/old.sh'), { force: true });
    verdict('revert', { target: 'tests', reason: 'tests/add.test.sh has no zero case.' });
  }
  else if (M === 'route' && key === 'tests-author-0' && k === 3) verdict('advance', { summary: 'Tests cover AC-1; left the zero case to implement, since no test can reach it.' }); // changes nothing
  else S[key]();
  const id = `t${process.pid}`;
  fs.writeFileSync(path.join(ROOT, `termkey-${id}`), key);
  const quota = (M === 'faults' && key === 'tests-author-0' && k === 1) || (M === 'reviewfail' && key === 'spec-reviewer-1' && k <= 2);
  // A repo's own output, full of billing, 401 and quota words, which must not read as a quota or account failure.
  const idle = M === 'noverdict' && key === 'spec-author-0';
  fs.writeFileSync(termFile(id), JSON.stringify({ id, exited: quota, code: quota ? 1 : 0,
    text: quota ? `> pipeline · glm-5.3\nError: ${process.env.FAKE_FATAL?.toUpperCase() ?? (process.env.FAKE_QUOTA === 'claude' ? "You've hit your Fable limit · resets 3pm (Australia/Sydney)" : 'Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-10-23')}`
      : idle ? 'M src/billing/invoice.ts\n✓ returns 401 Unauthorized without a token\n✓ rate_limit_exceeded after 5 tries\n✓ quota.ts usage limit for metered plans\n✓ Your sign-in has expired. Sign in again to continue.'
      : `${key} done` }));
  out({ kind: 'terminal', sessionId: id, label: key });
}
// FAKE_HOOKLESS: a row Paradev installs no state hooks for, so the driver must never wait on it.
if (c1 === 'agents' && c2 === 'wait' && process.env.FAKE_HOOKLESS) { process.stderr.write('fake: agents wait on a hookless terminal'); process.exit(1); }
// watchfail: one reviewer's wait answers with something that isn't JSON, while the other reviewer is still at work.
if (c1 === 'agents' && c2 === 'wait' && process.env.FAKE_MODE === 'watchfail') {
  const key = fs.readFileSync(path.join(ROOT, `termkey-${flag('terminal')}`), 'utf8');
  if (key === 'review-reviewer-1') out('agents wait: garbled');
  if (key === 'review-reviewer-2') { execFileSync('sleep', ['2']); fs.writeFileSync(path.join(D.ws[flag('workspace')].dir, 'src/late-reviewer.txt'), 'written after the other reviewer failed\n'); }
}
if (c1 === 'agents' && c2 === 'wait' && fs.existsSync(gone)) { process.stderr.write('fake: the agent exited'); process.exit(1); }
if (c1 === 'agents' && c2 === 'wait') out({ terminalId: flag('terminal'), state: 'idle', lastEventType: 'Stop' });
if (c1 === 'agents' && c2 === 'explain') out({ state: process.env.FAKE_HOOKLESS ? 'none' : fs.existsSync(gone) ? 'exited' : 'idle', because: 'fake', details: [], lastEventType: null, lastEventAt: null });
out('');
