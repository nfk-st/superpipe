/**
 * The inbox's rows and messages, as pure functions of one run's state. The IO shell (src/inbox.ts) reads
 * the files, drives the keys and spawns the drivers; everything here is a function of its inputs, under
 * node --test. One rule runs through it: no run ids, pids or stage flags reach the screen.
 */
import { basename } from 'node:path';
import type { HistoryEntry, RunState } from './types.ts';

export type Group = 'needs' | 'flight' | 'done' | 'hidden';
export type Kind = 'spec-ready' | 'code-ready' | 'go-back' | 'stuck' | 'waiting' | 'stopped' | 'running' | 'finished' | 'unreadable';

export interface RunDigest {
  id: string;
  slug: string;
  repo: string;
  group: Group;
  kind: Kind;
  /** The row's plain-English status. */
  status: string;
  /** The last history entry's ts: what sorting and age run on. */
  lastTs: string;
  run?: RunState;
  error?: string;
}

/** The default template's stages in English. An unknown id never shows: the row says "working". */
const STAGES: Record<string, string> = {
  grill: 'interviewing you about the brief',
  spec: 'writing the spec',
  tests: 'writing the tests',
  implement: 'writing the code',
  review: 'reviewing the code',
  ship: 'preparing the pull request',
  steward: 'tending the pull request',
  'approve-spec': 'waiting for your approval',
  'approve-ship': 'waiting for your approval',
};
const stageEnglish = (id: string) => STAGES[id] ?? 'working';

const TARGETS: Record<string, string> = { spec: 'the spec', tests: 'the tests', implement: 'the code' };
const targetEnglish = (id: string) => TARGETS[id] ?? 'an earlier stage';

/** A history line's stage column: the approval flags become a word, a plain word passes, the rest drops. */
const STAGE_WORDS: Record<string, string> = { 'approve-spec': 'approval', 'approve-ship': 'approval' };
const stageWord = (id: string) => STAGE_WORDS[id] ?? (/^[a-z0-9]+$/.test(id) ? id : '');
/** `goto` is the one event whose name is a CLI flag; everything else is already a word. */
const EVENT_WORDS: Record<string, string> = { goto: 'moved' };

const clip = (s: string, n: number) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * One run, classified. Never throws: a run whose state can't be read becomes an unreadable row that still
 * opens and archives, because "bad or old run files never crash it" is the operator's rule.
 */
export function digest(id: string, stateText: string | undefined, o: { driverAlive: boolean; archived: boolean; now: Date }): RunDigest {
  const slug = id.replace(/-20\d{10}$/, '') || id;
  if (o.archived || stateText === undefined) return { id, slug, repo: '?', group: 'hidden', kind: 'unreadable', status: '', lastTs: '' };
  const bad = (error: string): RunDigest => ({ id, slug, repo: '?', group: 'needs', kind: 'unreadable', status: 'unreadable run file', lastTs: '', error });
  let st: RunState;
  try { st = JSON.parse(stateText) as RunState; } catch (e) { return bad(`state.json isn't valid JSON: ${(e as Error).message}`); }
  if (st.version !== 2) return bad(`saved in another shape (version ${String(st.version ?? 1)})`);
  const last = st.history?.at(-1);
  if (typeof st.status !== 'string' || typeof st.current !== 'string' || !st.history?.length || typeof last?.ts !== 'string') {
    return bad('state.json is missing its status, current stage or history');
  }
  const base = { id, slug, repo: typeof st.repo === 'string' && st.repo ? basename(st.repo) : '?', lastTs: last.ts, run: st };

  if (st.status === 'done') {
    // Older than seven days it leaves the inbox, and so does one whose last entry has no readable time — it would never age out.
    const days = (o.now.getTime() - Date.parse(last.ts)) / 864e5;
    return { ...base, group: !Number.isFinite(days) || days > 7 ? 'hidden' : 'done', kind: 'finished', status: 'finished' };
  }
  if (st.status === 'paused') {
    const p = st.pause;
    if (p?.kind === 'approval' && p.pendingRevert) {
      return { ...base, group: 'needs', kind: 'go-back', status: `wants to go back to ${targetEnglish(p.pendingRevert.target ?? '')}` };
    }
    if (p?.kind === 'approval') {
      return st.current === 'approve-spec'
        ? { ...base, group: 'needs', kind: 'spec-ready', status: 'spec ready for your approval' }
        : { ...base, group: 'needs', kind: 'code-ready', status: 'code ready for your approval' };
    }
    // The pause message can carry the run's own id (the cap message does), so the row redacts it here.
    const first = clip(onScreen(String(p?.message ?? '').split('\n')[0] ?? '', id, slug), 80);
    return { ...base, group: 'needs', kind: 'stuck', status: first ? `needs you: ${first}` : 'needs you' };
  }
  if (st.status !== 'running') return bad(`state.json has status "${String(st.status)}"`);
  // A dead driver's stale waiting reads as stopped: the run needs a resume before anything else.
  if (!o.driverAlive) return { ...base, group: 'needs', kind: 'stopped', status: 'stopped mid-run' };
  if (st.waiting && Object.keys(st.waiting).length) return { ...base, group: 'needs', kind: 'waiting', status: 'waiting for you in its terminal' };
  return { ...base, group: 'flight', kind: 'running', status: stageEnglish(st.current) };
}

export function age(iso: string, now: Date): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const s = Math.max(0, (now.getTime() - ms) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** Keeps the paragraphs, breaks on spaces; a word longer than the width is kept whole. */
export function wrap(text: string, width: number): string {
  if (width < 2) return text;
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(' ').filter((w) => w !== '')) {
      if (!line) { line = word; continue; }
      if (line.length + 1 + word.length <= width) { line += ` ${word}`; continue; }
      out.push(line);
      line = word;
    }
    out.push(line);
  }
  return out.join('\n');
}

const OTHER_ID = /(\b[a-z0-9]+(?:-[a-z0-9]+)*)-20\d{10}\b/g;
const DRIVER_TAG = /^\[[a-z0-9-]+:[a-z0-9-]+\] /;

/** Ids, pids and the driver's `[slug:stage]` console chrome never reach the screen. Run ids hide in pause messages. */
export function onScreen(text: string, id: string, slug: string): string {
  return text.replaceAll(id, slug)
    .replace(OTHER_ID, '$1')
    .split('\n')
    .map((l) => l.replace(DRIVER_TAG, '').replace(/\bpid \d+\b/g, 'pid …'))
    .join('\n');
}

/** What the list shows, in order: needs, then in flight, then done, newest activity first within each group. */
export function visibleRows(digests: RunDigest[]): RunDigest[] {
  const ORDER: Record<Group, number> = { needs: 0, flight: 1, done: 2, hidden: 3 };
  return digests.filter((d) => d.group !== 'hidden')
    .sort((a, b) => ORDER[a.group] - ORDER[b.group] || Date.parse(b.lastTs || '0') - Date.parse(a.lastTs || '0'));
}

/**
 * The list area alone (group headers and rows, windowed to `height` lines). The shell adds its own title,
 * status and footer lines, so `height` is what's left for this.
 */
export function renderList(digests: RunDigest[], o: { selected: number; width: number; height: number; now: Date }): string {
  const rows = visibleRows(digests);
  if (!rows.length) return `${' '.repeat(Math.max(0, Math.floor((o.width - 14) / 2)))}No runs yet.`;
  // Every duplicate its id's stamp can tell apart gets its date, whichever sorts first: two bare copies of one slug can't be told apart.
  const labels = rows.map((d) => {
    const dup = rows.some((x) => x !== d && x.slug === d.slug);
    const m = d.id.match(/-(20\d{2})(\d{2})(\d{2})\d{4}$/);
    return dup && m ? `${d.slug} (${MONTHS[Number(m[2]) - 1]} ${Number(m[3])})` : d.slug;
  });
  const slugW = Math.max(...labels.map((s) => s.length));
  const repoW = Math.max(...rows.map((d) => d.repo.length));
  const sel = Math.max(0, Math.min(o.selected, rows.length - 1));
  const line = (i: number) => {
    const room = Math.max(0, o.width - (2 + slugW + 2 + repoW + 2) - 3 - 1);
    const status = room <= 0 ? '' : rows[i].status.length > room ? `${rows[i].status.slice(0, room - 1)}…` : rows[i].status;
    return `${labels[i].padEnd(slugW)}  ${rows[i].repo.padEnd(repoW)}  ${status.padEnd(room)} ${age(rows[i].lastTs, o.now).padStart(3)}`;
  };
  const lines: string[] = [];
  const atLine: number[] = [];
  for (const [group, header] of [['needs', 'Needs you'], ['flight', 'In flight'], ['done', 'Done']] as [Group, string][]) {
    const idxs = rows.map((d, i) => (d.group === group ? i : -1)).filter((i) => i >= 0);
    if (!idxs.length) continue;
    if (lines.length) lines.push('');
    lines.push(`\x1b[1m${header}\x1b[22m`);
    for (const i of idxs) {
      atLine[i] = lines.length;
      lines.push(i === sel ? `\x1b[7m> ${line(i)}\x1b[27m` : `  ${line(i)}`);
    }
  }
  const height = Math.max(1, Math.min(o.height, lines.length));
  const selLine = atLine[sel] ?? 0;
  const top = Math.min(Math.max(0, selLine - Math.floor(height / 2)), Math.max(0, lines.length - height));
  return lines.slice(top, top + height).join('\n');
}

const ACTIONS: Record<Kind, string[]> = {
  'spec-ready': ['approve', 'reply', 'full', 'archive'],
  'code-ready': ['approve', 'reply', 'full', 'archive'],
  'go-back': ['approve', 'reply', 'full', 'archive'],
  stuck: ['reply', 'full', 'archive'],
  stopped: ['reply', 'full', 'archive'],
  running: ['reply', 'full', 'archive'],
  waiting: ['open', 'full', 'archive'],
  finished: ['full', 'archive'],
  unreadable: ['full', 'archive'],
};

const lastEvent = (st: RunState | undefined, event: HistoryEntry['event'], stage?: string): HistoryEntry | undefined =>
  [...(st?.history ?? [])].reverse().find((h) => h.event === event && (stage === undefined || h.stage === stage));

/** What a message says and which keys work on it. The shell enables only the keys in `actions`. */
export function message(d: RunDigest, o: { width: number; now: Date; label?: string }): { title: string; body: string; actions: string[] } {
  const st = d.run;
  const last = (event: HistoryEntry['event'], stage?: string) => lastEvent(st, event, stage);
  const para = (head: string, tail?: string) => [head, tail?.trim()].filter(Boolean).join('\n\n');
  let body: string;
  switch (d.kind) {
    case 'spec-ready':
      body = `${para('The spec is written.', last('advance', 'spec')?.detail)}\n\na approves. r redoes the spec. f shows the spec.`;
      break;
    case 'code-ready':
      body = `${para('The code is written and reviewed.', last('advance', 'review')?.detail)}\n\na approves and pushes — it force-pushes and comments as you until the pull request closes. r replies instead. f shows the diff.`;
      break;
    case 'go-back': {
      const t = st?.pause?.pendingRevert;
      body = `${para(`The run wants to send its work back to ${targetEnglish(t?.target ?? '')}.`, t?.reason)}\n\na lets it. r sends the run somewhere else instead.`;
      break;
    }
    case 'stuck':
      body = `${st?.pause?.message ?? ''}\n\nr answers. An empty answer retries the run.`;
      break;
    case 'waiting':
      body = `${o.label ? o.label : 'An agent'} is waiting for you in its terminal.\n\no opens the ${d.slug} workspace in Paradev — or open the Paradev app and find ${d.slug}'s terminal.`;
      break;
    case 'stopped': {
      // A torn or hand-edited file reaches here with entries missing their ts: guard each, or one crashes the screen.
      const hist = (st?.history ?? []).slice(-5).map((h) =>
        [typeof h?.ts === 'string' ? h.ts.slice(5, 16).replace('T', ' ') : '', stageWord(h?.stage ?? ''),
          h?.event ? `${EVENT_WORDS[h.event] ?? h.event}: ${clip(h?.detail, 140)}` : ''].filter(Boolean).join(' '));
      body = [`It stopped during ${stageEnglish(st?.current ?? '')}.`, ...hist, '', 'r resumes it, with your reply as its note. An empty reply resumes it without one.'].join('\n');
      break;
    }
    case 'running':
      body = `It's ${stageEnglish(st?.current ?? '')}, driven in the background.\n\nr steers it: plan, tests or code. f shows the work so far.`;
      break;
    case 'finished':
      body = `${para('It finished.', last('advance')?.detail)}\n\nf shows the diff. x archives it.`;
      break;
    case 'unreadable':
      body = `${d.error ?? 'unreadable'}\n\nx archives it. The run is still on disk and resumable by hand.`;
      break;
  }
  return {
    title: onScreen(`${d.slug} — ${d.repo}\n${d.status}${d.lastTs ? ` · ${age(d.lastTs, o.now)}` : ''}`, d.id, d.slug),
    body: wrap(onScreen(body, d.id, d.slug), o.width),
    actions: ACTIONS[d.kind],
  };
}

/**
 * The argv tail (minus the node/cli.ts prefix) the inbox spawns, per the settled reply contract. A kind
 * that needs a picked stage and got none returns nothing: the shell refuses rather than guess.
 */
export function replyArgs(d: RunDigest, picked: 'spec' | 'tests' | 'implement' | undefined, note: string | undefined): string[] {
  const n = note && note.trim() ? ['--note', note] : [];
  switch (d.kind) {
    case 'spec-ready': return ['resume', d.id, '--goto', 'spec', ...n];
    case 'code-ready':
    case 'go-back': return picked ? ['resume', d.id, '--goto', picked, ...n] : [];
    case 'stuck':
    case 'stopped': return ['resume', d.id, ...n];
    case 'running': return picked ? ['steer', d.id, '--to', picked, ...n] : [];
    default: return [];
  }
}
