/**
 * The inbox: what bare `superpipe` opens in a terminal. Every string on screen comes from src/mail.ts,
 * pure and tested; this file owns the keyboard, the clock and the filesystem. Drivers it spawns for
 * replies run detached, so closing this never stops them.
 */
import { closeSync, openSync, readFileSync, statSync } from 'node:fs';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import * as readline from 'node:readline';
import * as sup from './paradev.ts';
import { frozenConfig, runDir, SUPERPIPE_HOME } from './config.ts';
import { liveDriver } from './driver.ts';
import { digest, message, onScreen, renderList, replyArgs, visibleRows, wrap, type RunDigest } from './mail.ts';

const RUNS = join(SUPERPIPE_HOME, 'runs');
const POLL_MS = 5000;
const CODE_APPROVE = 'Approve and push? Until the pull request closes, superpipe can push more commits to its branch, force-push it, and reply to comments from your GitHub account — all without asking again.';

type Mode = 'list' | 'message' | 'picker' | 'confirm';
type Stage = 'spec' | 'tests' | 'implement';

const exists = (p: string) => { try { statSync(p); return true; } catch { return false; } };

export async function inbox(): Promise<void> {
  let digests: RunDigest[] = [];
  let rows: RunDigest[] = [];
  let sel = 0;
  let mode: Mode = 'list';
  let scroll = 0;
  let status = '';
  let suspended = false;
  let closed = false;
  let openLabel: string | undefined;
  let confirmQ: { text: string; run: () => Promise<void>; from: Mode } | null = null;

  const width = () => process.stdout.columns ?? 80;
  const height = () => process.stdout.rows ?? 24;
  const say = (text: string) => { status = text; render(); };
  const now = () => new Date();

  // ---- rendering ---------------------------------------------------------------------------

  const render = () => {
    if (suspended || closed) return;
    const w = width();
    const out: string[] = [];
    let tail: string[] = [];
    if (mode === 'confirm' && confirmQ?.from === 'list') {
      out.push('\x1b[1msuperpipe inbox\x1b[22m', renderList(digests, { selected: sel, width: w, height: Math.max(1, height() - 6), now: now() }));
      tail = ['', ...wrap(confirmQ.text, Math.max(20, w - 2)).split('\n'), '\x1b[1my / n\x1b[22m'];
    } else if (mode !== 'list' && rows[sel]) {
      const m = message(rows[sel], { width: Math.max(20, w - 2), now: now(), label: openLabel });
      out.push(...m.title.split('\n').map((l) => `\x1b[1m${l}\x1b[22m`), '');
      const body = m.body.split('\n');
      const room = Math.max(1, height() - 8);
      scroll = Math.max(0, Math.min(scroll, Math.max(0, body.length - room)));
      out.push(...body.slice(scroll, scroll + room));
      if (mode === 'picker') tail = ['', '\x1b[1mWhere should it go?  1 plan   2 tests   3 code\x1b[22m  (Esc cancels)'];
      if (mode === 'confirm' && confirmQ) tail = ['', ...wrap(confirmQ.text, Math.max(20, w - 2)).split('\n'), '\x1b[1my / n\x1b[22m'];
      if (mode === 'message') {
        const KEYS: Record<string, string> = { approve: 'a approve', reply: 'r reply', full: 'f full', open: 'o open', archive: 'x archive' };
        tail = ['', (m.actions.map((a) => KEYS[a]).filter(Boolean).join('   ') + '   n/p thread   q back').trim()];
      }
    } else {
      mode = 'list';
      out.push('\x1b[1msuperpipe inbox\x1b[22m', renderList(digests, { selected: sel, width: w, height: Math.max(1, height() - 4), now: now() }));
      tail = ['↵ open   x archive   q quit'];
    }
    out.push(status.slice(0, Math.max(0, w - 1)));
    out.push(...tail);
    process.stdout.write(`\x1b[H\x1b[2J${out.join('\n')}\n`);
  };

  // ---- the runs on disk --------------------------------------------------------------------

  const refresh = async () => {
    const entries = await readdir(RUNS, { withFileTypes: true }).catch(() => []);
    const next: RunDigest[] = [];
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue; // .DS_Store and friends are not runs
      const text = await readFile(join(RUNS, e.name, 'state.json'), 'utf8').catch(() => undefined);
      const archived = text !== undefined && exists(join(RUNS, e.name, 'archived'));
      // Liveness only matters while the state says running: a pause or a finish has no driver to ask about.
      let alive = false;
      if (text?.includes('"running"')) {
        try { alive = JSON.parse(text).status === 'running' && Boolean(await liveDriver(e.name)); } catch { alive = false; }
      }
      next.push(digest(e.name, text, { driverAlive: alive, archived, now: now() }));
    }
    digests = next;
    const fresh = visibleRows(digests);
    const at = fresh.findIndex((d) => d.id === rows[sel]?.id);
    const openGone = mode !== 'list' && !fresh.some((d) => d.id === rows[sel]?.id);
    rows = fresh;
    sel = at >= 0 ? at : Math.max(0, Math.min(sel, rows.length - 1));
    if (openGone) { mode = 'list'; scroll = 0; openLabel = undefined; }
  };

  // ---- actions -----------------------------------------------------------------------------

  const askConfirm = (text: string, run: () => Promise<void>) => {
    // Where it came from is where a "no" returns to: x from the list must not strand the operator in a message.
    confirmQ = { text, run, from: mode };
    mode = 'confirm';
    render();
  };

  const spawnDriver = async (d: RunDigest, args: string[]) => {
    if (!args.length) { say('pick a stage first: 1, 2 or 3'); return; }
    const log = join(runDir(d.id), 'driver.out');
    const out = openSync(log, 'a');
    const child = spawn(process.execPath, [join(import.meta.dirname, 'cli.ts'), ...args],
      { detached: true, stdio: ['ignore', out, out] });
    child.unref();
    closeSync(out); // the child keeps its own copy; the parent's would leak one fd per reply
    status = `${args[0] === 'steer' ? 'steered' : 'resumed'} ${d.slug} in the background`;
    render();
    child.on('exit', (code) => {
      if (!code || closed) return;
      // The driver's console lines carry [slug:stage] chrome and the run's id; onScreen takes both off.
      let last = '';
      try { last = onScreen(readFileSync(log, 'utf8'), d.id, d.slug).split('\n').filter(Boolean).slice(-3).join(' · '); } catch { /* no output yet */ }
      status = `refused: ${last} (the whole error is in its driver.out)`;
      render();
    });
    await refresh();
    render();
  };

  const approve = async () => {
    const d = rows[sel];
    if (d.kind === 'code-ready') return askConfirm(CODE_APPROVE, () => spawnDriver(d, ['resume', d.id, '--approve']));
    await spawnDriver(d, ['resume', d.id, '--approve']);
  };

  const editorReply = async (d: RunDigest, stage: Stage | undefined) => {
    const r = await runEditor(d.slug);
    if (r.err) { say(r.err); return; }
    if (r.code !== 0) { say(`editor exited ${r.code}, nothing sent`); return; }
    if (!r.text.trim()) return askConfirm('Send with no note?', async () => { await spawnDriver(d, replyArgs(d, stage, undefined)); });
    await spawnDriver(d, replyArgs(d, stage, r.text));
  };

  const reply = () => {
    const d = rows[sel];
    if (d.kind === 'code-ready' || d.kind === 'go-back' || d.kind === 'running') {
      mode = 'picker';
      render();
      return;
    }
    return editorReply(d, undefined);
  };

  const archive = () => {
    const d = rows[sel];
    askConfirm(`Archive ${d.slug}? It disappears from the inbox; nothing is deleted.`, async () => {
      await writeFile(join(runDir(d.id), 'archived'), '');
      say(`archived ${d.slug}`);
      await refresh();
      render();
    });
  };

  const openParadev = () => {
    const d = rows[sel];
    if (!d.run?.workspaceId) { say("this run's state has no workspace to open"); return; }
    let failed = false;
    let err = '';
    const child = spawn(sup.BIN, ['workspaces', 'open', d.run.workspaceId, '--local'], { stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr?.on('data', (c) => { err += String(c); });
    // A spawn failure also fires close with no stderr: don't let it overwrite the real reason.
    child.on('error', (e) => { failed = true; say(`couldn't open Paradev: ${e.message}`); });
    child.on('close', (code) => { if (!failed) say(code ? `Paradev wouldn't open it: ${err.trim().slice(0, 120)}` : `opened ${d.slug} in Paradev`); });
  };

  // ---- full-screen children: the editor and the pager ---------------------------------------

  const fullscreen = (cmd: string[], input?: string): Promise<{ code: number; err?: string }> =>
    new Promise((resolve) => {
      suspended = true;
      process.stdin.pause();
      process.stdin.setRawMode(false);
      process.stdout.write('\x1b[H\x1b[2J\x1b[?25h');
      const child = spawn(cmd[0], cmd.slice(1), { stdio: [input === undefined ? 'ignore' : 'pipe', 'inherit', 'inherit'] });
      let done = false;
      const settle = (code: number, err?: string) => {
        if (done) return;
        done = true;
        suspended = false;
        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdout.write('\x1b[?25l');
        render();
        resolve({ code, err });
      };
      child.on('error', (e) => settle(127, `couldn't run ${cmd[0]}: ${e.message}`));
      child.on('close', (code) => settle(code ?? 1));
      if (input !== undefined) child.stdin?.end(input);
    });

  const runEditor = async (slug: string): Promise<{ code: number; err?: string; text: string }> => {
    const file = join(tmpdir(), `superpipe-reply-${slug}-${process.pid}.md`);
    // shortcut: an EDITOR value with quoted arguments containing spaces is unsupported, upgrade if anyone sets one.
    const cmd = (process.env.VISUAL ?? process.env.EDITOR ?? 'vi').split(/\s+/).filter(Boolean);
    if (!cmd.length) return { code: 1, err: '$VISUAL and $EDITOR are both empty: set one to your editor', text: '' };
    try {
      const r = await fullscreen([...cmd, file]);
      const text = await readFile(file, 'utf8').catch(() => '');
      return { ...r, text };
    } finally {
      await rm(file, { force: true });
    }
  };

  const full = async () => {
    const d = rows[sel];
    // A corrupt frozen config or a torn state can throw here: that's a refusal, not a crash.
    const r = await contentFor(d).catch((e: Error): { err: string; text?: undefined } => ({ err: `couldn't read this run's work: ${e.message}` }));
    if (r.err) { say(r.err); return; }
    // The default pager is the inbox's to pick flags for; an operator's own $PAGER gets plain text.
    const pager = (process.env.PAGER ?? 'less -RFX').split(/\s+/).filter(Boolean);
    const p = await fullscreen(pager, r.text);
    if (p.err) say(p.err);
    else if (p.code) say(`the pager exited ${p.code}`);
  };

  const contentFor = async (d: RunDigest): Promise<{ text?: string; err?: string }> => {
    if (!d.run) return { err: `nothing to show: ${d.error ?? 'unreadable'}` };
    let cfg: Awaited<ReturnType<typeof frozenConfig>> | undefined;
    try { cfg = await frozenConfig(d.id); } catch { cfg = undefined; }
    if (!cfg) return { err: `no frozen config for ${d.slug}, so there's no spec or diff to show` };
    const ids = cfg.stages.map((s) => s.id);
    const at = ids.indexOf(d.run.current);
    if (at >= 0 && at >= ids.indexOf('implement') && ids.indexOf('implement') >= 0) {
      const color = !process.env.PAGER;
      const diff = await promisify(execFile)('git', ['-C', d.run.dir, 'diff', ...(color ? ['--color=always'] : []), d.run.baseSha], { maxBuffer: 64 << 20 })
        .then((r) => String(r.stdout), () => undefined);
      if (diff === undefined) return { err: `git diff failed in ${d.slug}'s worktree` };
      if (!diff.trim()) return { err: 'nothing written yet' };
      return { text: diff };
    }
    let file = join(d.run.dir, cfg.paths.specDoc.replaceAll('{slug}', d.slug));
    if (exists(file) && statSync(file).isDirectory()) file = join(file, 'proposal.md'); // the OpenSpec preset's specDoc is a folder
    const text = await readFile(file, 'utf8').catch(() => undefined);
    return text === undefined ? { err: 'no spec yet' } : { text };
  };

  const waitingLabel = async (d: RunDigest): Promise<string | undefined> => {
    const keys = Object.keys(d.run?.waiting ?? {});
    if (!keys.length) return undefined;
    const text = await readFile(join(runDir(d.id), 'log.jsonl'), 'utf8').catch(() => '');
    for (const line of text.split('\n').filter(Boolean).reverse()) {
      try {
        const e = JSON.parse(line) as { terminalId?: string; msg?: string };
        if (e.terminalId && keys.includes(e.terminalId) && e.msg?.startsWith('launched ')) return e.msg.replace(/^launched \w+ /, '');
      } catch { /* a crash mid-append can leave a cut line */ }
    }
    return undefined;
  };

  // ---- keys ---------------------------------------------------------------------------------

  const can = (action: string) => message(rows[sel], { width: width(), now: now(), label: openLabel }).actions.includes(action);

  const quit = () => {
    closed = true;
    process.stdout.write('\x1b[H\x1b[2J');
    process.exit(0);
  };

  const openMessage = async () => {
    mode = 'message';
    scroll = 0;
    openLabel = undefined;
    if (rows[sel]) openLabel = await waitingLabel(rows[sel]);
    render();
  };

  const onKey = async (ch: string | undefined, key: { name?: string; ctrl?: boolean }) => {
    if (suspended || closed) return;
    if (!ch && !key?.name) return render();
    const name = key?.name ?? '';
    // Ctrl-C behaves as q everywhere: back out of a message, decline a confirm, and quit only from the list.
    if (key?.ctrl && name === 'c') {
      if (mode === 'list') return quit();
      ch = 'q';
    }
    if (mode === 'list') {
      if (name === 'up' || ch === 'k') sel = Math.max(0, sel - 1);
      else if (name === 'down' || ch === 'j') sel = Math.min(rows.length - 1, sel + 1);
      else if (name === 'return' && rows[sel]) return openMessage();
      else if (ch === 'x' && rows[sel]) return archive();
      else if (ch === 'q') return quit();
    } else if (mode === 'message' && rows[sel]) {
      if (name === 'up' || ch === 'k') scroll = Math.max(0, scroll - 1);
      else if (name === 'down' || ch === 'j') scroll += 1;
      else if (ch === 'n') { sel = Math.min(rows.length - 1, sel + 1); return openMessage(); }
      else if (ch === 'p') { sel = Math.max(0, sel - 1); return openMessage(); }
      else if (ch === 'a' && can('approve')) return approve();
      else if (ch === 'r' && can('reply')) return reply();
      else if (ch === 'f' && can('full')) return full();
      else if (ch === 'o' && can('open')) return openParadev();
      else if (ch === 'x') return archive();
      else if (ch === 'q' || name === 'escape') { mode = 'list'; status = ''; }
    } else if (mode === 'picker' && rows[sel]) {
      const stage: Stage | undefined = ch === '1' || ch === 'p' ? 'spec' : ch === '2' || ch === 't' ? 'tests' : ch === '3' || ch === 'c' ? 'implement' : undefined;
      if (stage) { mode = 'message'; return editorReply(rows[sel], stage); }
      if (name === 'escape' || ch === 'q') mode = 'message';
    } else if (mode === 'confirm' && confirmQ) {
      const go = confirmQ.run;
      const from = confirmQ.from;
      confirmQ = null;
      mode = from;
      if (ch === 'y') return go();
    }
    render();
  };

  // ---- the loop ------------------------------------------------------------------------------

  process.stdin.setRawMode(true);
  readline.emitKeypressEvents(process.stdin);
  process.stdin.resume();
  process.stdout.write('\x1b[?25l');
  // Raw mode makes Ctrl-C a keypress; a real signal still exits through cli.ts's handlers, and this restores either way.
  process.on('exit', () => {
    try { process.stdin.setRawMode(false); } catch { /* already restored */ }
    process.stdout.write('\x1b[?25h');
  });
  process.stdout.on('resize', () => render());
  setInterval(() => { void refresh().then(render); }, POLL_MS);
  await refresh();
  render();
  // Keys only after the first paint: keys pressed during boot would race the first read and paint an empty inbox.
  process.stdin.on('keypress', (ch: string | undefined, key: { name?: string; ctrl?: boolean }) => { void onKey(ch, key); });
  await new Promise<void>(() => undefined); // quit() exits the process; the loop keeps this alive
}
