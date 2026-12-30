/**
 * Walks a run through its template's stages. What an author wrote within its stage's paths is kept through a retry, a
 * failed gate, a pause or a loop-back: see settleTurn and jumpTo. The exception is a rebase abandoned half-resolved.
 */
import { appendFile, cp, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import picomatch from 'picomatch';
import * as g from './git.ts';
import * as sup from './paradev.ts';
import { callsFor } from './pr-reading.ts';
import { CMD, ROOT, SUPERPIPE_HOME, freezeConfig, runDir } from './config.ts';
import { sleep, supervise, type AgentResult } from './supervise.ts';
import type { AgentSpec, Config, HistoryEntry, Pause, Role, RunState, StageConfig, Verdict } from './types.ts';

const RUN_REL = '.pipeline/run';
const PROMPTS_REL = `${RUN_REL}/prompts`;
/** The shipped prompts, then the operator's own, which add prompts for new stages or override shipped ones. */
const PROMPT_DIRS = [join(ROOT, 'prompts'), join(SUPERPIPE_HOME, 'prompts')];

/** Undefined when the driver isn't a git checkout, as when installed from a package. */
export const driverCommit = () => g.head(ROOT).catch(() => undefined);

export const promptFile = (cfg: Config, stage: StageConfig, role: Role) =>
  role === 'reviewer' ? `${stage.id}.review.md` : stage.id === 'spec' && cfg.preset === 'openspec' ? 'spec.openspec.md' : `${stage.id}.md`;

/** Every agent the run launches, with its stage and role. */
export const lineup = (cfg: Config) => cfg.stages.flatMap((s) => [
  ...(s.author ? [{ s, role: 'author' as Role, a: s.author }] : []),
  ...(s.reviewers ?? []).map((a) => ({ s, role: 'reviewer' as Role, a })),
]);

/** Refuses a template with an agent that no prompt folder has a prompt for, so before a workspace exists or a stage runs. */
export function checkPrompts(cfg: Config) {
  const needed = new Set(lineup(cfg).map(({ s, role }) => promptFile(cfg, s, role)));
  const missing = [...needed].filter((f) => !PROMPT_DIRS.some((d) => existsSync(join(d, f))));
  if (missing.length) throw new Error(`The template's agents need ${missing.join(', ')}, which no prompt folder has. Add them to ${join(SUPERPIPE_HOME, 'prompts')}.`);
}

/** Frozen with the config, so editing a prompt mid-run can't change what that run's agents are told. */
async function freezePrompts(id: string) {
  const to = join(runDir(id), 'prompts');
  await rm(to, { recursive: true, force: true });
  for (const d of PROMPT_DIRS) if (existsSync(d)) await cp(d, to, { recursive: true });
}

export function checkRunExists(id: string) {
  if (!existsSync(runDir(id))) throw new Error(`No run called ${id} in ${dirname(runDir(id))}. List that folder to see your runs.`);
}

export async function load(id: string): Promise<RunState> {
  checkRunExists(id);
  const st = JSON.parse(await readFile(join(runDir(id), 'state.json'), 'utf8'));
  if (st.version !== 2) throw new Error(`Run ${id} was saved in another shape (version ${st.version ?? 1}), so ${CMD} can't resume it. Finish it with the superpipe that started it, or archive its workspace.`);
  return st;
}

const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** After a reboot or a kill -9, a pid file's number can belong to any program. If `ps` can't say, assume a driver: two at once would do more harm. */
const isDriver = (pid: number) => promisify(execFile)('ps', ['-ww', '-o', 'command=', '-p', String(pid)]).then((r) => r.stdout.includes('src/cli.ts'), () => isAlive(pid));

export async function liveDriver(id: string): Promise<number | undefined> {
  const pid = Number(await readFile(join(runDir(id), 'driver.pid'), 'utf8').catch(() => ''));
  return pid && isAlive(pid) && (await isDriver(pid)) ? pid : undefined;
}

/**
 * Makes this process the run's one driver until it exits: a second would close the first's agents and reset the tree
 * under it. A signal exits through process.exit (see cli.ts), so the pid file goes then too, and the message names the run.
 */
export async function claimRun(id: string) {
  const file = join(runDir(id), 'driver.pid');
  const mine = String(process.pid);
  // Created exclusively, so two drivers starting at once can't both pass the check. A dead driver's file is cleared
  // once; finding it taken again means another driver got in first.
  for (let retried = false; ; retried = true) {
    const created = await writeFile(file, mine, { flag: 'wx' }).then(() => true, (e: NodeJS.ErrnoException) => {
      if (e.code === 'EEXIST') return false;
      throw e;
    });
    if (created) break;
    // shortcut: a stale pid can also belong to another run's driver, so the error says how to clear it. Check which run it drives if that bites.
    const pid = await liveDriver(id);
    // Our own pid is stale too: a container's driver can restart with the pid it had before.
    if ((pid && pid !== process.pid) || retried) throw new Error(`Another ${CMD}${pid ? ` (pid ${pid})` : ''} is still driving this run. Stop it first, or delete ${file} if that process is driving another run.`);
    await rm(file, { force: true });
  }
  process.on('exit', (code) => {
    // Only our own: the file may hold the next driver's pid by now.
    try { if (readFileSync(file, 'utf8') === mine) rmSync(file); } catch { /* already gone */ }
    if (code > 128) console.log(`\nInterrupted. Resume with: ${CMD} resume ${id}`);
  });
}

// Parallel reviewers save concurrently, so writes are serialised through one chain.
let saving: Promise<void> = Promise.resolve();
export function save(st: RunState): Promise<void> {
  const snapshot = JSON.stringify(st, null, 2);
  saving = saving.catch(() => undefined).then(async () => {
    await mkdir(runDir(st.id), { recursive: true });
    const file = join(runDir(st.id), 'state.json');
    await writeFile(file + '.tmp', snapshot);
    await rename(file + '.tmp', file);
  });
  return saving;
}

async function log(st: RunState, msg: string, extra: Record<string, unknown> = {}) {
  const ts = new Date().toISOString();
  console.log(`${ts.slice(11, 19)} [${st.slug}:${st.current}] ${msg}`);
  await appendFile(join(runDir(st.id), 'log.jsonl'), JSON.stringify({ ts, stage: st.current, msg, ...extra }) + '\n');
}

function record(st: RunState, stage: string, event: HistoryEntry['event'], detail: string) {
  st.history.push({ ts: new Date().toISOString(), stage, event, detail });
}

async function saveArtifact(st: RunState, name: string, content: string) {
  const dir = join(runDir(st.id), 'artifacts');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), content);
  return join(dir, name);
}

const oneLine = (s: string, n: number) => s.replace(/\s+/g, ' ').trim().slice(0, n);

function stageOf(cfg: Config, id: string): StageConfig {
  const s = cfg.stages.find((x) => x.id === id);
  if (!s) throw new Error(`The run is at stage ${id}, which its frozen config doesn't have.`);
  return s;
}
const idx = (cfg: Config, id: string) => cfg.stages.findIndex((s) => s.id === id);

/** Whether the stage ran before this visit. The first stage's first visit has no enter event at all. */
function ranBefore(st: RunState, stage: string) {
  const entered = st.history.findLastIndex((h) => h.event === 'enter' && h.stage === stage);
  return entered > 0 && st.history.slice(0, entered).some((h) => h.stage === stage);
}

/** Earlier stages with an author to redo the work, plus this one for its reviewers when it has an author. */
const revertTargets = (cfg: Config, stage: StageConfig, role: Role) =>
  cfg.stages.slice(0, idx(cfg, stage.id) + (role === 'reviewer' ? 1 : 0)).filter((s) => s.author).map((s) => s.id);

const SUBJECT = /^(feat|fix|docs|test|refactor|perf|chore|build|ci|style|revert)(\([^()\s]+\))?!?: [^A-Z\s]/;

export function subjectFor(stage: StageConfig, v: Partial<Pick<Verdict, 'subject' | 'summary'>>): { subject: string; fallback: boolean } {
  const s = v.subject;
  if (typeof s === 'string' && !s.includes('\n') && s.length <= 72 && SUBJECT.test(s)) return { subject: s, fallback: false };
  const prefix = `${stage.commitType ?? 'chore'}: `;
  let text = (v.summary ?? '').replace(/\s+/g, ' ').trim().split(/(?<=[.!?]) /)[0];
  // Lowercase "Added", but leave README.md and AGENTS.md alone.
  if (/^[A-Z][a-z]/.test(text)) text = text[0].toLowerCase() + text.slice(1);
  const room = 65 - prefix.length;
  if (text.length > room) {
    const cut = text.lastIndexOf(' ', room);
    text = text.slice(0, cut > 0 ? cut : room);
  }
  text = text.replace(/[\s.,;:!?-]+$/, '');
  return { subject: prefix + (text || `${stage.id} stage`), fallback: true };
}

/** A whole `{paths.<name>}` entry stands for that profile path's globs. A path the profile doesn't set stands for none. */
function expandPaths(cfg: Config, globs?: string[] | null): string[] {
  return (globs ?? []).flatMap((x) => {
    const name = x.match(/^\{paths\.(\w+)\}$/)?.[1];
    return name ? (cfg.paths as Record<string, string | string[] | undefined>)[name] ?? [] : x;
  });
}

export function writePolicy(cfg: Config, slug: string, stage: StageConfig) {
  const sub = (globs: string[]) => globs.map((x) => x.replaceAll('{slug}', slug));
  const writable = sub([...expandPaths(cfg, stage.writes), ...(stage.extraWritable ?? [])]);
  const forbidden = sub([...expandPaths(cfg, stage.forbids), ...(stage.extraForbidden ?? [])]);
  const except = sub(stage.forbiddenExcept ?? []);
  const w = picomatch(writable, { dot: true });
  const f = picomatch(forbidden, { dot: true, ignore: except });
  return { writable, forbidden, except, allows: (p: string) => w(p) && !f(p) };
}

/** `only`: the files a conflict turn may edit, in place of the stage's paths. */
async function writeContext(st: RunState, cfg: Config, stage: StageConfig, role: Role, extra: { authorSummary?: string; suite?: string; only?: string[] } = {}) {
  const dir = join(st.dir, RUN_REL);
  await mkdir(dir, { recursive: true });
  // The whole folder, not only the run's own: an agent leaves notes there too.
  await writeFile(join(st.dir, '.pipeline/.gitignore'), '*\n');
  await rm(join(st.dir, PROMPTS_REL), { recursive: true, force: true });
  await cp(join(runDir(st.id), 'prompts'), join(st.dir, PROMPTS_REL), { recursive: true });
  const format = (await readFile(join(st.dir, PROMPTS_REL, `format.${cfg.preset}.md`), 'utf8')).replaceAll('{slug}', st.slug).trim();

  const policy = writePolicy(cfg, st.slug, stage);
  const out = [
    `# Pipeline context: ${st.slug}`,
    '',
    `- Stage: **${stage.id}** (${cfg.stages.map((s) => s.id).join(' → ')})`,
    `- Your role: **${role}**`,
    `- Attempt: ${st.attempts + 1} of ${cfg.limits.maxAttemptsPerStage}`,
    `- Branch: \`${st.branch}\`. The whole feature so far: \`git diff ${st.baseSha}\``,
    `- Spec document: \`${cfg.paths.specDoc.replaceAll('{slug}', st.slug)}\``,
    `- Test command: \`${withBase(st, cfg.commands.test)}\``,
    ...(cfg.commands.checks?.length ? [`- Other checks: ${cfg.commands.checks.map((c) => `\`${withBase(st, c)}\``).join(', ')}`] : []),
    ...(stage.pr && cfg.ship.prBody === 'none' ? ["- PR body: none. This repo's PRs carry a title only, and the driver titles the PR with the feature's own commit subject, so don't write `.pipeline/run/pr.md`."] : []),
    '',
    '## Paths',
    extra.only
      ? `You may modify only the files with conflicts: ${quoted(extra.only)}. Edits to any other file are undone.`
      : role === 'author'
        ? `You may modify files matching: ${policy.writable.length ? quoted(policy.writable) : '(nothing)'}`
        : 'You are a reviewer. Do not modify any file except your verdict file; edits are discarded.',
    ...(policy.forbidden.length && !extra.only ? [`Never modify: ${quoted(policy.forbidden)}${policy.except.length ? `, except ${quoted(policy.except)}` : ''}`] : []),
    ...(role === 'author' && stage.interactive
      ? ['', '## The human is at your terminal', "This stage is interactive, so contract rule 5 doesn't apply. Ask the human what you need, one question at a time, and wait for each answer. Ending a turn to wait for their reply doesn't end the stage: only your verdict does."]
      : []),
    ...(format ? ['', '## Spec format', format] : []),
    '',
    '## Brief',
    st.brief.trim(),
  ];
  const start = st.stageStart[stage.id];
  const revisited = ranBefore(st, stage.id);
  if (role === 'reviewer') {
    out.push('', '## What you are reviewing');
    if (!stage.author) out.push(`The complete feature: \`git diff ${st.baseSha}\`.`);
    else out.push(`The ${stage.id} author's work on this visit: \`git diff ${start} HEAD\`.`);
    if (stage.author && revisited) {
      out.push(`This stage ran before, so its earlier work is already in the tree. Review all of the stage's work in its paths, not only this visit's changes. The whole feature: \`git diff ${st.baseSha}\`.`);
    }
    if (extra.authorSummary) out.push('', `Author's summary: ${extra.authorSummary}`);
    if (extra.suite) out.push('', '## The test suite now', extra.suite);
  }
  if (st.notes.length) {
    out.push('', '## Notes from the human running this pipeline', 'These apply to every stage. Follow them.', '');
    for (const n of st.notes) out.push(`- ${n}`);
  }
  if (role === 'author' && st.feedback.length) {
    out.push('', '## Address this first');
    if ((await g.head(st.dir)) !== start) {
      out.push(`Your previous draft is still in place, committed at HEAD: \`git diff ${start} HEAD\`. Revise it to address the points below. Do not start over, and keep everything that was not criticised.`);
    } else if (revisited && !st.revisit && !stage.watch) { // each of a watch's visits answers something new
      out.push('This stage ran before, and its work is still in the tree, with any edits the human has made to it. Update it to address the points below. Do not start over, and keep everything that was not criticised.');
    }
    out.push('');
    for (const f of st.feedback) out.push(f, '');
  }
  if (st.revisit) {
    out.push('', '## Why the run came back through here', 'The run was sent back to an earlier stage. Make sure the work accounts for why:', '');
    for (const r of st.revisit.reasons) out.push(r, '');
    if (role === 'author' && revisited) out.push("This stage ran before, and its work is still in the tree. Update it to account for these reasons; don't start over.");
  }
  const recent = st.history.filter((h) => h.event !== 'enter').slice(-15);
  if (recent.length) {
    out.push('', '## Run history (most recent last)');
    for (const h of recent) out.push(`- ${h.ts.slice(5, 16)} ${h.stage} ${h.event}: ${oneLine(h.detail, 200)}`);
  }
  await writeFile(join(dir, 'context.md'), out.join('\n') + '\n');
}

const CLAUDE_LOCAL = '.claude/settings.local.json';
// Work that outlives an agent's turn is lost when the driver judges the turn over; the contract's rule 9 alone didn't
// stop Fable starting it. A bare tool name removes the tool even under --dangerously-skip-permissions.
// Not CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: with these denies it also removed Bash (measured 25 Oct).
const CLAUDE_DENY = ['Agent', 'Monitor', 'Workflow', 'CronCreate', 'Bash(run_in_background:true)'];
let warnedNotIgnored = false;

async function readClaudeLocal(st: RunState): Promise<Record<string, any> | undefined> {
  const file = join(st.dir, CLAUDE_LOCAL);
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    await log(st, `${CLAUDE_LOCAL} isn't valid JSON, so the driver leaves it alone`);
    return undefined;
  }
}

/** Through `.pipeline/run`, which is ignored, so a crash mid-write leaves no stray file for the write policy. */
async function writeClaudeLocal(st: RunState, s: Record<string, any>) {
  const tmp = join(st.dir, RUN_REL, `claude-settings.${process.pid}.${Math.random().toString(36).slice(2)}`);
  await mkdir(join(st.dir, RUN_REL), { recursive: true });
  await mkdir(join(st.dir, '.claude'), { recursive: true });
  await writeFile(tmp, JSON.stringify(s, null, 2) + '\n');
  await rename(tmp, join(st.dir, CLAUDE_LOCAL));
}

const isSymlink = (st: RunState, rel: string) => lstat(join(st.dir, rel)).then((s) => s.isSymbolicLink(), () => false);

/**
 * Merged into what's there, and only where git ignores the file: an untracked one would fail every write policy. Not
 * through a symlink either: the rules would reach every worktree sharing it, and a rename would replace the link.
 */
async function denyBackgroundWork(st: RunState) {
  // Symlinks first: `git check-ignore` fails outright on a path beyond one.
  if ((await isSymlink(st, '.claude')) || (await isSymlink(st, CLAUDE_LOCAL)) || !(await g.isIgnored(st.dir, CLAUDE_LOCAL))) {
    if (!warnedNotIgnored) await log(st, `${CLAUDE_LOCAL} isn't ignored here, or is shared through a symlink, so Claude agents run without the driver's deny rules`);
    warnedNotIgnored = true;
    return;
  }
  const s = await readClaudeLocal(st);
  if (!s) return;
  const deny: string[] = s.permissions?.deny ?? [];
  const missing = CLAUDE_DENY.filter((d) => !deny.includes(d));
  if (!missing.length) return;
  st.claudeDeny = { added: [...new Set([...(st.claudeDeny?.added ?? []), ...missing])] };
  // Saved before the write, so a crash between them leaves `resume` knowing what to take back.
  await save(st);
  await writeClaudeLocal(st, { ...s, permissions: { ...s.permissions, deny: [...deny, ...missing] } });
}

/** The person's own sessions in this workspace shouldn't silently lose these tools, at a pause or after the run. */
async function releaseDenies(st: RunState) {
  const mine = st.claudeDeny;
  if (!mine) return;
  const s = await readClaudeLocal(st);
  // Still on record, so a later release takes them back once the file can be read.
  if (!s) return;
  const deny = (s.permissions?.deny ?? []).filter((d: string) => !mine.added.includes(d));
  const permissions = { ...s.permissions, deny };
  if (!deny.length) delete permissions.deny;
  const rest = { ...s, permissions };
  if (!Object.keys(permissions).length) delete rest.permissions;
  if (!Object.keys(rest).length) await rm(join(st.dir, CLAUDE_LOCAL), { force: true });
  else await writeClaudeLocal(st, rest);
  delete st.claudeDeny;
}

const copyRef = (st: RunState) => `refs/superpipe/${st.id}/${Date.now()}`;

/** One an agent or the human left stopped. It has to end before the driver commits: aborting it later would drop every commit made since. */
async function abortStrayRebase(st: RunState) {
  if (!(await g.rebasing(st.dir))) return;
  const copy = copyRef(st);
  await g.saveCopy(st.dir, copy);
  await g.git(st.dir, ['rebase', '--abort']);
  await log(st, `aborted the rebase left in progress. A copy of the worktree as it was is at ${copy}`);
}

/**
 * Keeps the Mac from idle sleep while `work` runs. Sleep drops an agent's connection mid-turn, and stalls a gate, whose
 * time limit runs on meanwhile.
 */
async function awake<T>(work: () => Promise<T>): Promise<T> {
  // -w ends it when this process ends, since a SIGINT exit or a kill never reaches the `finally`. Without caffeinate
  // (not macOS), the spawn fails, and nothing else changes.
  const hold = spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' }).on('error', () => undefined);
  try {
    return await work();
  } finally {
    hold.kill();
  }
}

/**
 * Around one launch, or a whole batch of parallel reviewers: a release per reviewer could pull the
 * rules while a sibling is still launching or running.
 */
async function whileAgentsRun<T>(st: RunState, run: () => Promise<T>): Promise<T> {
  await denyBackgroundWork(st);
  try {
    const r = await run();
    // The driver's own rebase stays stopped between its conflict turns.
    if (!st.watch?.rebasing) await abortStrayRebase(st);
    return r;
  } finally {
    await releaseDenies(st);
  }
}

export const labelOf = (a: AgentSpec) => a.label ?? (a.model ? `${a.agent}:${a.model}` : a.agent);

async function runAgent(st: RunState, cfg: Config, stage: StageConfig, role: Role, spec: AgentSpec, n: number): Promise<AgentResult> {
  const verdictRel = `${RUN_REL}/verdict-${stage.id}-${role}${n ? `-${n}` : ''}.json`;
  const verdictAbs = join(st.dir, verdictRel);
  // A verdict left by an earlier visit would otherwise be read as this agent's.
  await rm(verdictAbs, { force: true });
  // Codex reads only AGENTS.md on its own, so a CLAUDE.md-only repo has to be named here.
  const instructions = cfg.instructions ?? ['AGENTS.md', 'CLAUDE.md'].find((f) => existsSync(join(st.dir, f)));
  const files = [`${PROMPTS_REL}/_contract.md`, ...(instructions ? [instructions] : []), `${PROMPTS_REL}/${promptFile(cfg, stage, role)}`, `${RUN_REL}/context.md`];
  const prompt = [
    'You are one stage of an automated pipeline. Read these files in order and follow them exactly:',
    ...files.map((f, i) => `${i + 1}. ${f}`),
    `Your verdict file is ${verdictRel}. Writing it is your final action.`,
  ].join('\n');
  const label = labelOf(spec);

  let terminalId: string;
  try {
    terminalId = (await sup.agentsCreate({ ...spec, workspaceId: st.workspaceId, prompt })).sessionId;
  } catch (e) {
    return { kind: 'fail', fatal: e instanceof sup.ChatSessionError, reason: `Failed to launch ${label}: ${(e as Error).message}` };
  }
  st.activeTerminals.push(terminalId);
  await save(st);
  await log(st, `launched ${role} ${label}`, { terminalId });
  const interactive = role === 'author' && !!stage.interactive;
  if (interactive) await sup.notify(`${st.slug}: ${stage.id} is ready for you`, `Talk with ${label} in its terminal.`, { workspaceId: st.workspaceId, terminalId });
  let r: AgentResult;
  try {
    r = await supervise({
      workspaceId: st.workspaceId, terminalId, label, targets: revertTargets(cfg, stage, role), verdictAbs,
      timeoutSec: stage.timeoutSec ?? cfg.limits.defaultTimeoutSec,
      humanWaitSec: cfg.limits.humanWaitSec,
      stallSec: cfg.limits.stallSec,
      interactive,
      fatalPhrases: cfg.fatalPhrases ?? [],
      nudgeText: `You stopped without writing ${verdictRel}. Finish the stage if it isn't finished, then write the verdict per ${PROMPTS_REL}/_contract.md.`,
      invalidText: (err) => `Your verdict file ${verdictRel} is invalid: ${err}. Rewrite it per ${PROMPTS_REL}/_contract.md.`,
      log: (m) => log(st, m, { terminalId }),
      onBlocked: async () => {
        await log(st, `${label} is waiting for input`, { terminalId });
        await sup.notify(`${st.slug}: ${stage.id} needs you`, `${label} is waiting for input.`, { workspaceId: st.workspaceId, terminalId });
      },
      onWait: async (waiting) => {
        if (waiting) {
          st.waiting = { ...st.waiting, [terminalId]: new Date().toISOString() };
          // A blocked agent logs through onBlocked; an interactive turn-end would otherwise be invisible in the log.
          if (interactive) await log(st, `${label} is waiting for you`, { terminalId });
        } else if (st.waiting) {
          delete st.waiting[terminalId];
          if (!Object.keys(st.waiting).length) delete st.waiting;
        }
        await save(st);
      },
    });
  } catch (e) {
    // A result, not a throw: the other reviewers must still be awaited and reset, and an author's turn still settled.
    r = { kind: 'fail', fatal: true, reason: `The driver failed watching ${label}: ${(e as Error).message}` };
  } finally {
    // Only this terminal's entry: a sibling reviewer still waiting keeps its own.
    if (st.waiting) {
      delete st.waiting[terminalId];
      if (!Object.keys(st.waiting).length) delete st.waiting;
      await save(st);
    }
  }
  const closed = await closeTerminal(st, terminalId);
  if (closed || r.kind === 'verdict') return r; // a verdict is an agent's final action, so that one has finished
  return { ...r, fatal: true, reason: `${r.reason}\n\nIts terminal wouldn't close, so ${label} may still be working. The run paused rather than launch another agent beside it.` };
}

/** False if the terminal may still have an agent at work, which leaves it on record for a resume to close. */
async function closeTerminal(st: RunState, terminalId: string): Promise<boolean> {
  const gone = await sup.terminalsClose(st.workspaceId, terminalId).then(() => true, () =>
    sup.terminalsList(st.workspaceId).then((all) => !all.some((t) => t.terminalId === terminalId), () => false));
  if (gone) st.activeTerminals = st.activeTerminals.filter((t) => t !== terminalId);
  return gone;
}

/** `report`: a red gate that no longer gates, for the stage's reviewers to judge. */
type GateResult = { ok: true; report?: string } | { ok: false; reason: string };

/** Unique per run, so a later visit's logs never overwrite an earlier one's. */
const visitKey = (st: RunState, stage: StageConfig) => `${st.history.length}-${stage.id}-a${st.attempts + 1}`;

/** `{base}` lets a monorepo's commands test only what the run changed, as in `nx affected --base={base}`. */
const withBase = (st: RunState, cmd: string) => cmd.replaceAll('{base}', st.baseSha);

/**
 * The stage's work is committed before its commands run, so what they leave in the tree is nobody's: the next author's
 * turn would commit it, or lose an attempt over it.
 */
async function discardLeftovers(st: RunState) {
  const left = await g.changedFiles(st.dir, 'HEAD');
  if (!left.length) return;
  // While the PR is watched, no agent is at work, so the human may be.
  const copy = st.watch?.gating ? copyRef(st) : undefined;
  if (copy) await g.saveCopy(st.dir, copy);
  await g.resetHard(st.dir, 'HEAD');
  await log(st, `undid ${left.length} file(s) the driver's commands left in the tree: ${g.firstTen(left)}${copy ? `. A copy is at ${copy}` : ''}`);
}

/**
 * A failing `testCmd` runs once more, so one flaky test doesn't cost the stage, unless it was killed for hanging. A
 * command that edits a tracked file fails too: from there on, the commands judge code that isn't what's committed.
 */
async function runCommands(st: RunState, stage: StageConfig, cmds: string[], testCmd?: string): Promise<GateResult> {
  const visit = visitKey(st, stage);
  try {
    for (const raw of cmds) {
      const cmd = withBase(st, raw);
      const runOnce = async (n: number) => {
        const r = await g.sh(cmd, st.dir);
        return { ...r, file: await saveArtifact(st, `${visit}-r${n}-${cmd.replace(/\W+/g, '_').slice(0, 40)}.log`, r.output) };
      };
      await log(st, `gate: ${cmd}`);
      let r = await runOnce(1);
      if (r.code !== 0 && raw === testCmd && !r.killed) {
        const again = await runOnce(2);
        if (again.code === 0) await log(st, `flaky: \`${cmd}\` failed, then passed on a re-run (${r.file})`);
        r = again;
      }
      if (r.code !== 0) {
        return { ok: false, reason: `The driver ran \`${cmd}\` and it failed (exit ${r.code}). Full log: ${r.file}. Last lines:\n\n\`\`\`\n${g.tail(r.output, 120)}\n\`\`\`` };
      }
      const edited = await g.editedFiles(st.dir);
      if (edited.length) {
        return { ok: false, reason: `The driver ran \`${cmd}\` and it passed, but it edited ${g.firstTen(ticked(edited))}, so it didn't judge the committed code. The driver undid those edits. If they're right, as a formatter's are, make them yourself. If the command edits those files on every run, return \`blocked\`: the human has to change the command.` };
      }
    }
    return { ok: true };
  } finally {
    await discardLeftovers(st);
  }
}

/**
 * A red gate holds until the branch has code: a committed change that no stage up to this one may write. After that
 * a passing suite says nothing about the tests, so the result goes to the reviewers instead.
 */
async function runGate(st: RunState, cfg: Config, stage: StageConfig): Promise<GateResult> {
  if (stage.gate === 'green') return runCommands(st, stage, [cfg.commands.test, ...(cfg.commands.checks ?? [])], cfg.commands.test);
  if (stage.gate !== 'red' || cfg.testsMustFailBeforeImplement === false) return { ok: true };
  const r = await g.sh(withBase(st, cfg.commands.test), st.dir);
  const file = await saveArtifact(st, `${visitKey(st, stage)}-red.log`, r.output);
  await discardLeftovers(st);
  // Not proof that the behaviour is missing: a suite that never ends says nothing about it.
  if (r.killed) {
    return { ok: false, reason: `The driver ran \`${cfg.commands.test}\` and killed it, because it hadn't finished within its time limit. Make every test end by itself, with a timeout on anything it waits for. Full log: ${file}. Last lines:\n\n\`\`\`\n${g.tail(r.output, 40)}\n\`\`\`` };
  }
  const upTo = cfg.stages.slice(0, idx(cfg, stage.id) + 1).map((s) => writePolicy(cfg, st.slug, s));
  const committed = (await g.git(st.dir, ['diff', '--name-only', '--no-renames', '-z', st.baseSha, 'HEAD'])).split('\0').filter(Boolean);
  const code = committed.find((f) => !upTo.some((p) => p.allows(f)));
  if (code) {
    await log(st, `red gate not enforced: the branch already has code (${code}), so the suite's result goes to the reviewers`);
    const result = r.code === 0 ? 'passes' : `fails (exit ${r.code})`;
    return {
      ok: true,
      report: `\`${cfg.commands.test}\` ${result}. The branch already has code (\`${code}\`), so this isn't a gate: judge whether the tests now cover what the run came back for, and would fail without its fix. Full log: ${file}.${r.code ? `\n\n\`\`\`\n${g.tail(r.output, 40)}\n\`\`\`` : ''}`,
    };
  }
  if (r.code !== 0) return { ok: true };
  return {
    ok: false,
    reason: `\`${cfg.commands.test}\` passes with no implementation, so the new tests either don't exercise the new behaviour or aren't picked up by the test command. Make them fail because the behaviour is missing.`,
  };
}

type Outcome =
  | { kind: 'advance'; summary: string }
  | { kind: 'retry'; reason: string }
  /** Reviewers want changes to the author's work: keep it and have the author revise it. */
  | { kind: 'revise'; reason: string }
  | { kind: 'revert'; target: string; reason: string }
  | { kind: 'escalate'; reason: string };

/**
 * The author-turn invariant. Files outside the stage's paths go back to the stage's start, and everything else since
 * then becomes the visit's one commit, whatever built it: a draft, retries, the agent's own commits. A soft reset, not
 * --amend, because an amend fails when the author has undone every change. Returns the files it put back.
 */
async function settleTurn(st: RunState, cfg: Config, stage: StageConfig, v: Verdict | undefined): Promise<string[]> {
  const start = st.stageStart[stage.id];
  await g.attach(st.dir, st.branch);
  const policy = writePolicy(cfg, st.slug, stage);
  const outside = (await g.changedFiles(st.dir, start)).filter((f) => !policy.allows(f));
  if (outside.length) {
    // Staged first: `git restore` can't delete a new file that was never added.
    await g.git(st.dir, ['add', '-A']);
    await g.restorePaths(st.dir, start, outside);
    await log(st, `undid edits outside ${stage.id}'s paths: ${g.firstTen(outside)}`);
  }
  await g.git(st.dir, ['reset', '--soft', start]);
  const { subject, fallback } = subjectFor(stage, v ?? {});
  const committed = await g.commitAll(st.dir, subject);
  if (committed && v && fallback) await log(st, `no usable commit subject from the author; using "${subject}"`);
  return outside;
}

const undoneNote = (files: string[]) =>
  `Your edits to ${g.firstTen(ticked(files))} were undone, because they're outside this stage's writable paths. The rest of your work is kept, committed at HEAD. If one of those files genuinely has to change, return a revert verdict targeting the stage that owns it.`;

/** Runs and settles one author turn. Returns why the stage can't go on to its checks, or nothing, with `st.authored` set. */
async function authorTurn(st: RunState, cfg: Config, stage: StageConfig, author: AgentSpec): Promise<Outcome | undefined> {
  await writeContext(st, cfg, stage, 'author');
  // On record before the launch: if the driver dies or its commit fails before the turn is settled, a resume settles it.
  st.turnOpen = true;
  await save(st);
  const r = await whileAgentsRun(st, () => runAgent(st, cfg, stage, 'author', author, 0));
  const outside = await settleTurn(st, cfg, stage, r.kind === 'verdict' ? r.verdict : undefined);
  delete st.turnOpen;
  if (r.kind === 'verdict' && r.verdict.verdict === 'advance' && !outside.length) st.authored = { commit: await g.head(st.dir), summary: r.verdict.summary };
  await save(st);
  if (r.kind === 'fail') {
    const reason = outside.length ? `${r.reason}\n\n${undoneNote(outside)}` : r.reason;
    return r.fatal ? { kind: 'escalate', reason } : { kind: 'retry', reason };
  }
  const v = r.verdict;
  await log(st, `author verdict: ${v.verdict}${v.target ? ` → ${v.target}` : ''}`, { verdict: v });
  if (v.verdict === 'blocked') return { kind: 'escalate', reason: `${labelOf(author)} is blocked: ${v.reason}` };
  if (v.verdict === 'revert') return { kind: 'revert', target: v.target!, reason: v.reason };
  if (outside.length) return { kind: 'retry', reason: undoneNote(outside) };
}

async function runStage(st: RunState, cfg: Config, stage: StageConfig): Promise<Outcome> {
  if (st.watch?.rebasing) return resolveConflicts(st, cfg, stage);
  let authorSummary: string | undefined;

  if (stage.author) {
    if (st.authored) await log(st, `${stage.id}'s author had already finished, so the stage goes on from its checks`);
    else {
      const stopped = await authorTurn(st, cfg, stage, stage.author);
      if (stopped) return stopped;
    }
    authorSummary = st.authored!.summary;
    const checks = await runCommands(st, stage, (stage.checks ?? []).map((c) => c.replaceAll('{slug}', st.slug)));
    if (!checks.ok) return { kind: 'retry', reason: checks.reason };
  }

  // At a review-only stage too: don't spend reviewer time on a tree that's already red.
  const judged = await g.head(st.dir);
  const gate = await runGate(st, cfg, stage);
  // Another stage's gate can pass without a green suite, or without running it.
  if (gate.ok && stage.watch) st.watch!.gated = judged;
  if (!gate.ok) {
    if (stage.author) return { kind: 'retry', reason: gate.reason };
    const back = cfg.stages.slice(0, idx(cfg, stage.id)).findLast((s) => s.author && s.gate === 'green');
    return back ? { kind: 'revert', target: back.id, reason: gate.reason } : { kind: 'escalate', reason: gate.reason };
  }

  const reviewers = stage.reviewers ?? [];
  if (!reviewers.length) return { kind: 'advance', summary: authorSummary ?? '' };

  st.authorCommit = await g.head(st.dir);
  await save(st);
  await writeContext(st, cfg, stage, 'reviewer', { authorSummary, suite: gate.report });
  const results = await whileAgentsRun(st, () => Promise.all(reviewers.map((a, i) => runAgent(st, cfg, stage, 'reviewer', a, i + 1))));
  await g.attach(st.dir, st.branch);
  if (!(await g.isClean(st.dir)) || (await g.head(st.dir)) !== st.authorCommit) {
    await log(st, 'discarding edits made by reviewers');
    await g.resetHard(st.dir, st.authorCommit);
  }
  delete st.authorCommit;

  const verdicts = results.flatMap((r, i) => (r.kind === 'verdict' ? [{ v: r.verdict, who: labelOf(reviewers[i]) }] : []));
  // Its author has something to answer, even if another reviewer's failure is what stops the stage.
  if (verdicts.some(({ v }) => v.verdict !== 'advance')) delete st.authored;
  for (const { v, who } of verdicts) await log(st, `reviewer ${who}: ${v.verdict}${v.target ? ` → ${v.target}` : ''}`, { verdict: v });
  const said = verdicts.map(({ v, who }) => `${who}: ${v.verdict}${v.target ? ` → ${v.target}` : ''}: ${v.reason}`);
  const failed = results.flatMap((r, i) => (r.kind === 'fail' ? [`${labelOf(reviewers[i])}: ${r.reason}`] : []));
  // The other reviewers' verdicts go with the failure, so the person resuming sees what they found.
  if (failed.length) return { kind: 'escalate', reason: `Reviewer(s) failed:\n${failed.join('\n')}${said.length ? `\n\nThe other reviewers said:\n${said.join('\n')}` : ''}` };

  if (verdicts.some(({ v }) => v.verdict === 'blocked')) return { kind: 'escalate', reason: `A reviewer is blocked. The reviewers said:\n${said.join('\n')}` };

  // Every target is valid by now: supervise refused any other and asked the reviewer to rewrite it.
  const reverts = verdicts.filter(({ v }) => v.verdict === 'revert');
  if (reverts.length) {
    const named = [...new Set(reverts.map(({ v }) => v.target!))].sort((a, b) => idx(cfg, a) - idx(cfg, b));
    const reason = reverts.map(({ v, who }) => `Reviewer ${who} (sends to ${v.target}): ${v.reason}`).join('\n\n');
    if (named[0] === stage.id) return { kind: 'revise', reason };
    // Appended, so the truncated views (status, notifications, run history) still lead with the reviewers' words.
    const split = named.length > 1
      ? `\n\nThese reviewers named different stages (${named.join(', ')}). Do the part that belongs to your stage, and leave the rest to the stage it names.`
      : '';
    return { kind: 'revert', target: named[0], reason: reason + split };
  }

  return { kind: 'advance', summary: authorSummary ?? verdicts.map(({ v }) => v.summary).join(' / ') };
}

async function pause(st: RunState, p: Pause) {
  if (st.watch?.rebasing) await abandonRebase(st);
  if (st.turnOpen || st.authorCommit) {
    p = { ...p, message: `${p.message}\n\nThe stage was cut off partway, so resuming may undo edits you make here. It keeps a copy of any it undoes, and logs where.` };
  }
  st.status = 'paused';
  st.pause = { ...p, head: await g.head(st.dir) };
  record(st, st.current, p.kind === 'approval' ? 'pause' : 'escalate', p.message);
  await save(st);
  await log(st, `PAUSED (${p.kind}): ${p.message}`);
  await sup.notify(`${st.slug}: ${p.kind === 'approval' ? 'approval needed' : 'needs you'}`, oneLine(p.message, 180), { workspaceId: st.workspaceId });
  console.log(`\nResume with: ${CMD} resume ${st.id} [--approve] [--note "..."] [--goto <stage>]\n`);
}

async function enter(st: RunState, stage: string) {
  st.current = stage;
  st.stageStart[stage] = await g.head(st.dir);
  st.attempts = 0;
  st.reviewRounds = 0;
  delete st.authored;
  // A watch stage's visit answers one event on the PR, so arriving any other way means watching first.
  if (st.watch) delete st.watch.visiting;
  record(st, stage, 'enter', `at ${st.stageStart[stage].slice(0, 8)}`);
}

/** Keeps the furthest stage the run came back from, and every reason, until that stage advances. */
function noteRevisit(st: RunState, cfg: Config, reason: string) {
  const r = st.revisit;
  st.revisit = {
    from: cfg.stages[Math.max(idx(cfg, st.current), r ? idx(cfg, r.from) : -1)].id,
    reasons: [...(r?.reasons ?? []), reason],
  };
}

/** Keeps the tree: every later stage's work stays, and `target` starts over from HEAD, so its new work is one more commit on top. */
async function jumpTo(st: RunState, cfg: Config, target: string, reason: string, event: 'revert' | 'goto') {
  if (st.watch?.rebasing) await abandonRebase(st);
  const from = st.current;
  // A forward goto isn't a loop-back. The jump is recorded after the enter, or ranBefore would count it as an earlier visit.
  if (idx(cfg, target) <= idx(cfg, from)) noteRevisit(st, cfg, reason);
  await enter(st, target);
  record(st, target, event, `from ${from}: ${reason}`);
  st.feedback = [reason];
}

/**
 * Puts the tree in order before the run goes on. A turn is left open by a driver that died or whose own commit failed,
 * and a rebase by a driver that died during a conflict turn or by the human at a pause. An author that had finished
 * goes again only if there's something new for it: a note, or a change to the tree.
 */
async function recover(st: RunState, cfg: Config, note?: string) {
  const stage = stageOf(cfg, st.current);
  const midStage = st.authorCommit || st.turnOpen || st.authored;
  if (st.watch?.rebasing) await abandonRebase(st);
  else await abortStrayRebase(st);
  // What the human changed since the stage was cut off can't be told from what its agents left, and some of it is undone.
  const copy = st.authorCommit || st.turnOpen ? copyRef(st) : undefined;
  if (copy) await g.saveCopy(st.dir, copy);
  // A cut-off stage's agents may have switched it, and both branches below put that right.
  const off = copy ? undefined : await offBranch(st);
  if (off) throw new Error(off);
  if (st.watch?.gating) {
    const left = await g.uncommittedFiles(st.dir);
    if (left.length) throw new Error(`The driver was stopped while its checks ran, and the worktree has uncommitted changes to ${g.firstTen(ticked(left))}, which could be theirs or yours. Commit what's yours and remove the rest, then resume.`);
    delete st.watch.gating;
  }
  if (st.authorCommit) {
    await g.attach(st.dir, st.branch);
    await g.resetHard(st.dir, st.authorCommit);
    delete st.authorCommit;
    await log(st, "the last driver stopped while reviewers ran; reset to the author's commit");
  } else if (st.turnOpen) {
    await settleTurn(st, cfg, stage, undefined);
    delete st.turnOpen;
    await log(st, 'settled the author turn the last driver left open');
  } else if (st.setupDone && (st.pause || (stage.watch && !st.watch?.visiting))) {
    // Not before setup has succeeded: what setup itself left untracked must still pause the run. A stopped watch had no
    // agent at work either.
    await keepHumanEdits(st, st.pause?.head ?? (await g.head(st.dir)));
  }
  if (copy) {
    const undone = await g.changedFiles(st.dir, copy);
    if (undone.length) await log(st, `undid changes to ${g.firstTen(undone)}. A copy is at ${copy}`);
    else await g.git(st.dir, ['update-ref', '-d', copy]);
  }
  if (!midStage) return;
  const head = await g.head(st.dir);
  if (st.authored?.commit === head && !note && (await g.isClean(st.dir))) return;
  delete st.authored;
  if (stage.author && head !== st.stageStart[stage.id]) {
    st.feedback = [...st.feedback, "The driver was interrupted during this stage, and your work so far is kept. Finish it if it isn't finished."];
  }
}

/** What to tell a human who left the worktree on another branch or commit. The next turn would move the run's branch there, dropping its commits. */
async function offBranch(st: RunState): Promise<string | undefined> {
  const at = (await g.git(st.dir, ['branch', '--show-current'])).trim();
  if (at === st.branch) return;
  return `The worktree is on ${at ? `branch ${at}` : 'a detached HEAD'}, not the run's branch. Go back with \`git -C ${st.dir} switch ${st.branch}\`, cherry-pick any commits you made there and want in the run, then resume.`;
}

/**
 * Edits made while the run was paused become the human's own commit, and the current stage's visit starts after it,
 * so the stage's next turn neither undoes them as out of its paths nor answers for them.
 */
async function keepHumanEdits(st: RunState, before: string) {
  const edited = await g.changedFiles(st.dir, 'HEAD');
  if (edited.length) await g.commitAll(st.dir, 'chore: edits made while the run was paused');
  const now = await g.head(st.dir);
  if (now === before) return;
  // What the stage had committed is now earlier work, which its author and reviewers are told of only on a new visit.
  if (before !== st.stageStart[st.current]) record(st, st.current, 'enter', `at ${now.slice(0, 8)}, after the human's edits`);
  st.stageStart[st.current] = now;
  await log(st, `kept what the human changed while the run was paused${edited.length ? `, committing ${g.firstTen(edited)}` : ''}`);
}

/** Refuses to send the run to a stage the template lacks, or ahead past an approval without --approve: past approve-ship, a mistyped stage would push work nobody approved. */
export function checkTarget(st: RunState, cfg: Config, flag: '--goto' | '--to', target: string, approve?: boolean) {
  if (idx(cfg, target) < 0) throw new Error(`${flag} must be one of ${cfg.stages.map((s) => s.id).join(', ')}`);
  const skipped = cfg.stages.slice(idx(cfg, st.current), idx(cfg, target)).filter((s) => s.human).map((s) => s.id);
  if (skipped.length && !approve) throw new Error(`${flag} ${target} would skip ${skipped.join(' and ')}, where the run waits for your approval. To go there anyway, add --approve.`);
}

export async function resume(st: RunState, cfg: Config, o: { approve?: boolean; note?: string; goto?: string }) {
  const p = st.pause;
  if (o.goto !== undefined) checkTarget(st, cfg, '--goto', o.goto, o.approve); // an empty one too, as from an unset shell variable
  if (p?.kind === 'approval' && !o.approve && !o.goto) throw new Error(`Paused for approval: ${p.message}\nPass --approve, or --goto <stage> --note "..." to send the run elsewhere.`);
  if (o.note) st.notes.push(o.note);
  // An agent the last driver launched may still be at work, and would edit the tree under the next one.
  for (const t of st.activeTerminals) {
    if (!(await closeTerminal(st, t))) throw new Error(`An earlier agent may still be working in terminal ${t}, and Paradev couldn't close it. Close it in Paradev, then resume again.`);
  }
  // A driver that died mid-launch left its deny rules behind.
  await releaseDenies(st);
  await recover(st, cfg, o.note).catch((e: Error) => {
    // steer has stopped the driver by now, and the refusal says to resume.
    throw o.goto ? new Error(`${e.message}\nThen run this same command again: a plain \`resume\` wouldn't go to ${o.goto}.`) : e;
  });
  st.status = 'running';
  // The cap catches a loop while nobody is watching, so a human picking the run up starts a fresh count.
  st.transitions = 0;
  // Likewise a fresh watch window, and one more visit for a head the last visit couldn't fix.
  if (st.watch) {
    st.watch.since = new Date().toISOString();
    delete st.watch.visited;
  }
  delete st.pause;
  // A driver that died mid-wait left these behind; its terminals are closed above.
  delete st.waiting;
  if (o.goto) {
    const reason = [
      o.note ? `The human sent the run here: ${o.note}` : 'The human sent the run here.',
      // Wherever the human sends the work, what the reviewers found still applies.
      ...(p?.pendingRevert ? [`The reviewers had asked for a revert to ${p.pendingRevert.target}: ${p.pendingRevert.reason}`] : []),
    ].join('\n\n');
    await jumpTo(st, cfg, o.goto, reason, 'goto');
  } else if (p?.kind === 'approval') {
    record(st, st.current, 'approve', p.message);
    if (p.pendingRevert) await jumpTo(st, cfg, p.pendingRevert.target, p.pendingRevert.reason, 'revert');
    else await onAdvance(st, cfg, stageOf(cfg, st.current), 'approved');
  } else if (p) {
    // An escalation keeps the tree: the stage goes again from where it stopped, with a fresh budget.
    st.attempts = 0;
    st.reviewRounds = 0;
    record(st, st.current, 'resume', o.note ?? p.message);
  }
  await save(st);
}

async function onAdvance(st: RunState, cfg: Config, stage: StageConfig, summary: string) {
  let shipped: string | undefined;
  if (stage.pr && cfg.ship.push !== false) {
    // Before any bookkeeping, so a failed push leaves the run at this stage, to go again once it's fixed.
    try {
      shipped = await ship(st, cfg);
    } catch (e) {
      const error = (e as Error).message;
      st.feedback = [`The driver couldn't push the branch: ${error}`];
      await pause(st, { kind: 'escalation', message: `Pushing failed: ${error}. Fix it and resume.` });
      return;
    }
  }
  const briefFile = join(st.dir, RUN_REL, 'brief.md');
  const brief = existsSync(briefFile) ? await readFile(briefFile, 'utf8') : '';
  if (brief.trim()) {
    st.brief = brief;
    await save(st); // before the file goes, so a driver that dies here can't lose the new brief
    await log(st, `took the brief ${stage.id} wrote`);
  }
  await rm(briefFile, { force: true });
  record(st, stage.id, 'advance', summary);
  st.feedback = [];
  if (st.revisit?.from === stage.id) delete st.revisit;
  if (stage.watch) {
    // Back to watching, which pushes this visit's work.
    if (st.watch!.visiting?.ci) st.watch!.visited = st.watch!.visiting.ci;
    delete st.watch!.visiting;
    return;
  }
  const next = cfg.stages[cfg.stages.indexOf(stage) + 1];
  if (next) return enter(st, next.id);
  await finish(st, shipped ?? summary);
}

async function finish(st: RunState, summary: string) {
  st.status = 'done';
  await save(st);
  await log(st, 'DONE');
  await sup.notify(`${st.slug}: done`, summary, { workspaceId: st.workspaceId });
}

/** `output` is gh's answer alone if it succeeded, without any warning it printed beside it, and otherwise why it failed. */
export const gh = (dir: string, args: string[], sec = 120): Promise<{ code: number; output: string }> =>
  promisify(execFile)('gh', args, { cwd: dir, timeout: sec * 1000, maxBuffer: 64 << 20 }).then(
    (r) => ({ code: 0, output: r.stdout }),
    (e) => ({ code: 1, output: e.code === 'ENOENT' ? "gh isn't on your PATH" : e.killed ? `no answer in ${sec}s` : e.stderr || e.message }),
  );

/** The commit the run's branch is at on origin, or nothing if it isn't there. */
const originHead = async (st: RunState) => (await g.git(st.dir, ['ls-remote', 'origin', `refs/heads/${st.branch}`])).split('\t')[0];

/**
 * Pushes `head` by its sha, as the human can move the branch meanwhile, and over HTTP git reads a branch again after its
 * pre-push hook. After a rebase, it may replace the PR's head, but only the head the driver rebased from: any other is
 * someone else's push.
 */
async function push(st: RunState, head: string) {
  const from = st.watch?.rebasedFrom;
  const there = from && (await originHead(st));
  // `rebasedFrom` stays until the PR shows the rebase. Once origin has it, a push only adds to it, and needs no lease.
  const lease = there && !(await g.isAncestor(st.dir, there, head)) ? [`--force-with-lease=${st.branch}:${from}`] : [];
  await g.git(st.dir, ['push', ...lease, 'origin', `${head}:refs/heads/${st.branch}`]);
  // What -u would set for a branch pushed by name, so `git pull` works in the worktree.
  await g.git(st.dir, ['config', `branch.${st.branch}.remote`, 'origin']);
  await g.git(st.dir, ['config', `branch.${st.branch}.merge`, `refs/heads/${st.branch}`]);
  st.pushed = head;
}

/** Pushes, and opens the PR unless one is already open. A failed push throws; a failed `gh` only reports, since the branch is up. */
async function ship(st: RunState, cfg: Config): Promise<string> {
  await push(st, await g.head(st.dir));
  // A run that comes back through this stage has already opened its PR, and the push updated it.
  const open = await gh(st.dir, ['pr', 'list', '--head', st.branch, '--state', 'open', '--json', 'url', '--jq', '.[0].url // empty']);
  const openUrl = open.code === 0 && open.output.trim();
  if (openUrl) {
    await log(st, `PR already open: ${openUrl}`);
    return `Pushed ${st.branch} to its open PR: ${openUrl}`;
  }
  const prFile = join(st.dir, RUN_REL, 'pr.md');
  const body = existsSync(prFile) ? await readFile(prFile, 'utf8') : `Pipeline run ${st.id}`;
  const titleOnly = cfg.ship.prBody === 'none';
  // Title-only: the feature's own commit subject, rather than the ship author's second guess at it.
  const title = (titleOnly
    ? (await g.git(st.dir, ['log', '--reverse', '--format=%s', `${st.baseSha}..HEAD`])).match(/^(feat|fix|refactor|perf)\b.*/m)?.[0]
    : body.match(/^#\s+(.+)$/m)?.[1].trim()) ?? st.slug;
  const args = ['pr', 'create', '--base', st.baseBranch, '--head', st.branch, '--title', title, '--body', titleOnly ? '' : body.replace(/^#\s+.+\n+/, '')];
  if (cfg.ship.draftPr !== false) args.push('--draft');
  const r = await gh(st.dir, args);
  await log(st, r.code === 0 ? `PR: ${r.output.trim()}` : `gh pr create failed (push succeeded): ${g.tail(r.output, 5)}`);
  return r.code === 0 ? `PR: ${r.output.trim()}` : `Pushed ${st.branch}, but gh pr create failed; open the PR by hand.`;
}

type Watched = { kind: 'ended'; message: string } | { kind: 'pause'; message: string } | { kind: 'event'; ci?: string; feedback: string[] };

async function ghJson(st: RunState, args: string[]): Promise<{ json?: any; output: string }> {
  const r = await gh(st.dir, args);
  try {
    return { json: r.code === 0 ? JSON.parse(r.output) : undefined, output: r.output };
  } catch {
    return { output: r.output };
  }
}

/** git's hints come after its error, and would crowd it out of a message's last lines. */
const withoutHints = (error: string) => error.split('\n').filter((l) => !l.startsWith('hint:')).join('\n');

const ticked = (files: string[]) => files.map((f) => `\`${f}\``);
const quoted = (files: string[]) => ticked(files).join(', ');

/** Runs the stage's gate on HEAD, for the watch to push once it passes. */
async function gateToPush(st: RunState, cfg: Config, stage: StageConfig): Promise<GateResult> {
  // Read first, as the human can commit while it runs.
  const head = await g.head(st.dir);
  st.watch!.gating = true;
  await save(st);
  const gate = await awake(() => runGate(st, cfg, stage));
  delete st.watch!.gating;
  if (gate.ok) st.watch!.gated = head;
  await save(st);
  return gate;
}

/**
 * The base moved under the PR, so the branch moves onto its new tip, keeping the history linear. The green gate checks
 * the result before the next poll pushes it. A gate that fails is a visit for the stage, and so is a conflict, which
 * the visit resolves with the rebase stopped.
 */
async function rebaseOntoBase(st: RunState, cfg: Config, stage: StageConfig, tip: string, head: string): Promise<Watched | undefined> {
  const at = tip.slice(0, 8);
  // Set before the rebase, so a human's rebase at a pause it leads to can be pushed too.
  st.watch!.rebasedFrom = head;
  // A human's rebase the watch hasn't seen yet holds a newer base than baseSha, whose commits mustn't be replayed. An
  // older merge-base means the base was rewritten, and baseSha still marks where the run's own commits begin.
  const common = (await g.git(st.dir, ['merge-base', head, tip])).trim();
  const from = (await g.isAncestor(st.dir, st.baseSha, common)) ? common : st.baseSha;
  const r = await g.rebaseOnto(st.dir, tip, from);
  if (r.conflicts.length) {
    st.watch!.rebasing = { onto: tip, from, files: r.conflicts };
    await log(st, `${st.baseBranch} moved to ${at}: rebasing ${st.branch} onto it stopped on conflicts`);
    // `pause` abandons the rebase.
    const unmarked = await cantCheck(st, r.conflicts);
    return unmarked ? { kind: 'pause', message: unmarked } : { kind: 'event', feedback: [] };
  }
  if (r.error) return { kind: 'pause', message: `Rebasing ${st.branch} onto ${st.baseBranch} (${at}) failed: ${g.tail(withoutHints(r.error), 5)}` };
  const gate = await rebased(st, cfg, stage, tip, from, '');
  return gate.ok ? undefined : { kind: 'event', feedback: [gate.reason] };
}

async function rebased(st: RunState, cfg: Config, stage: StageConfig, onto: string, from: string, how: string): Promise<GateResult> {
  const at = onto.slice(0, 8);
  st.baseSha = onto;
  delete st.watch!.rebasing;
  // After conflicts, the start is still the last stop. Were it kept, a turn that fixes a failed gate would squash the commits replayed since into its own.
  st.stageStart[stage.id] = await g.head(st.dir);
  await save(st);
  await log(st, `${st.baseBranch} moved to ${at}: rebased ${st.branch} onto it${how}`);
  const gate = await gateToPush(st, cfg, stage);
  if (gate.ok) return gate;
  return {
    ok: false,
    reason: `${st.baseBranch} moved to ${at}, so the driver rebased ${st.branch} onto it, and the green gate now fails. What landed on ${st.baseBranch}: \`git log -p ${from}..${onto}\`. Make the code work with it:\n\n${gate.reason}`,
  };
}

/**
 * Puts the branch back where the rebase onto the moved base started, the PR's head, with no rebase in progress. The
 * visit for the conflicts is over: the watch finds the move again, and starts the next one from there.
 */
async function abandonRebase(st: RunState) {
  if (await g.rebasing(st.dir)) await g.git(st.dir, ['rebase', '--abort']);
  // An agent's own git commands can leave the branch anywhere, which a reset covers too.
  const from = st.watch!.rebasedFrom!;
  await g.attach(st.dir, st.branch);
  await g.resetHard(st.dir, from);
  delete st.watch!.rebasing;
  // Its start was a conflict stop, which the next turn's soft reset would rebuild the branch on. A visit enters afresh.
  delete st.watch!.visiting;
  await save(st);
  await log(st, `abandoned the rebase onto ${st.baseBranch}: ${st.branch} is back at ${from.slice(0, 8)}`);
}

const MARKER = /^(<{7}|>{7})( |$)/m;

const withMarkers = (st: RunState, files: string[]) =>
  files.filter((f) => existsSync(join(st.dir, f)) && MARKER.test(readFileSync(join(st.dir, f), 'utf8')));

/**
 * Checked as a stop begins. git marks no conflict in a binary file, or in one a side deleted, so a turn that left it
 * alone would pass the marker check, and the rebase would drop the feature's change to it unseen.
 */
async function cantCheck(st: RunState, files: string[]): Promise<string | undefined> {
  const marked = withMarkers(st, files);
  const unmarked = files.filter((f) => !marked.includes(f));
  if (!unmarked.length) return;
  return `Rebasing ${st.branch} onto ${st.baseBranch} stopped on conflicts git couldn't mark, in ${quoted(unmarked)}: a binary file, or one deleted on one side. Without markers the driver can't check a resolution, so it put ${st.branch} back at the PR's head. Rebase it onto origin/${st.baseBranch} by hand, then resume: the driver pushes the result.`;
}

/** Each conflict stop is a turn for the stage's author. Any way out but a finished rebase or a retry leaves it for `pause` or `jumpTo` to abandon. */
async function resolveConflicts(st: RunState, cfg: Config, stage: StageConfig): Promise<Outcome> {
  const rebasing = st.watch!.rebasing!;
  const { onto, from } = rebasing;
  const base = st.baseBranch;
  const author = stage.author!;
  for (;;) {
    // From state, not git: a turn that stages a conflicted file takes it off git's list.
    const files = rebasing.files;
    const stop = await g.head(st.dir);
    const [sha, subject] = (await g.git(st.dir, ['log', '-1', '--format=%h%x00%s', 'REBASE_HEAD'])).trim().split('\0');
    // A retry at this stop keeps the reasons it was given. A new stop starts afresh.
    if (!st.feedback.length) {
      st.feedback = [
        `${base} moved to ${onto.slice(0, 8)}, and the driver is rebasing ${st.branch} onto it. Replaying ${sha} ("${subject}") conflicts in ${quoted(files)}. Resolve those conflicts, keeping what both sides meant. Edit only those files, and leave no conflict markers. Don't stage, commit or continue anything: the driver does. The commit being replayed: \`git show ${sha}\`. What landed on ${base}: \`git log -p ${from}..${onto}\`.`,
      ];
    }
    // So the context doesn't take the stop for an earlier draft.
    st.stageStart[stage.id] = stop;
    const before = await g.indexEntries(st.dir);
    await writeContext(st, cfg, stage, 'author', { only: files });
    const r = await whileAgentsRun(st, () => runAgent(st, cfg, stage, 'author', author, 0));
    if (!(await g.rebasing(st.dir)) || (await g.head(st.dir)) !== stop) {
      return { kind: 'escalate', reason: `${labelOf(author)} ran git's rebase or commit commands itself while resolving conflicts, so the driver put ${st.branch} back as it was. Rebase it onto origin/${base} by hand, then resume.` };
    }
    const outside = await g.restoreStop(st.dir, before, files);
    if (outside.length) await log(st, `undid edits outside the conflicted files: ${g.firstTen(outside)}`);
    const undone = outside.length
      ? `Your edits to ${g.firstTen(ticked(outside))} were undone: while the rebase is stopped, you may edit only the conflicted files. The green gate runs once the rebase is done, and anything else that has to change comes back to you then.`
      : '';
    if (r.kind === 'fail') return { kind: r.fatal ? 'escalate' : 'retry', reason: [r.reason, undone].filter(Boolean).join('\n\n') };
    const v = r.verdict;
    await log(st, `author verdict: ${v.verdict}${v.target ? ` → ${v.target}` : ''}`, { verdict: v });
    if (v.verdict === 'blocked') return { kind: 'escalate', reason: `${labelOf(author)} is blocked resolving the conflicts in ${quoted(files)}: ${v.reason}` };
    if (v.verdict === 'revert') return { kind: 'revert', target: v.target!, reason: v.reason };
    if (undone) return { kind: 'retry', reason: undone };
    const marked = withMarkers(st, files);
    if (marked.length) return { kind: 'retry', reason: `Conflict markers remain in ${quoted(marked)}. Resolve every conflict in them.` };
    await g.git(st.dir, ['--literal-pathspecs', 'add', '-A', '--', ...files]);
    const c = await g.rebaseContinue(st.dir);
    st.feedback = [];
    if (c.conflicts.length) {
      await log(st, `resolved the conflicts in ${files.join(', ')}, and the next commit conflicts too`);
      rebasing.files = c.conflicts;
      const unmarked = await cantCheck(st, c.conflicts);
      if (unmarked) return { kind: 'escalate', reason: unmarked };
      continue;
    }
    if (c.error) return { kind: 'escalate', reason: `Continuing the rebase onto ${base} failed, so the driver aborted it: ${g.tail(withoutHints(c.error), 5)}` };
    const gate = await rebased(st, cfg, stage, onto, from, ', resolving its conflicts');
    return gate.ok ? { kind: 'advance', summary: v.summary } : { kind: 'retry', reason: gate.reason };
  }
}

/**
 * What to add when the PR ended during a visit, whose commits it then never got. Not pushed even so: that could bring
 * a deleted branch back. Compared by patch, as a rebase that wasn't pushed either rewrites every commit.
 */
async function missedBy(st: RunState, prHead: string): Promise<string> {
  const branch = `refs/heads/${st.branch}`;
  // Not the base's tip: once that holds the PR's commits, there's nothing left to compare the rebased ones with.
  const fork = (await g.git(st.dir, ['merge-base', branch, `refs/remotes/origin/${st.baseBranch}`])).trim();
  const missed = await g.git(st.dir, ['log', '--format=%h %s', '--cherry-pick', '--right-only', `${prHead}...${branch}`, `^${fork}`])
    .then((s) => s.split('\n').filter(Boolean), () => undefined);
  if (!missed) return `. Its last head, ${prHead.slice(0, 8)}, isn't in this clone, so check the local ${st.branch} for commits that missed it`;
  return missed.length ? `. ${missed.length} commit(s) missed it, and are only on the local ${st.branch}: ${g.firstTen(missed)}` : '';
}

/**
 * Reads the run's PR until it merges or closes, CI fails on the head the run pushed, a comment calls for a visit, a
 * rebase onto the moved base conflicts or fails the gate, or the human is needed.
 */
async function watchPr(st: RunState, cfg: Config, stage: StageConfig): Promise<Watched> {
  const days = cfg.limits.watchDays;
  const watch = (st.watch ??= { since: new Date().toISOString() });
  await log(st, `watching the PR for ${st.branch}`);
  let ghFailures = 0;
  const readFailed = (what: string, output: string): Watched | undefined =>
    ++ghFailures >= 5 ? { kind: 'pause', message: `${what} failed 5 times running: ${g.tail(output, 5)}` } : undefined;
  let viewer: string | undefined;
  /** One reading. Undefined means nothing yet, or a failure to try again. */
  const look = async (): Promise<Watched | undefined> => {
    if (Date.now() - Date.parse(watch.since) >= days * 864e5) return { kind: 'pause', message: `Watched the PR for ${days} day(s) (limits.watchDays) without it merging or closing. Resume to watch as long again.` };
    const view = await ghJson(st, ['pr', 'view', st.branch, '--json', 'state,url,number,headRefOid,statusCheckRollup']);
    const pr = view.json;
    if (!pr) return readFailed(`\`gh pr view ${st.branch}\``, view.output);
    if (pr.state !== 'OPEN') return { kind: 'ended', message: `PR ${pr.state.toLowerCase()}: ${pr.url}${await missedBy(st, pr.headRefOid)}` };
    const off = await offBranch(st);
    if (off) return { kind: 'pause', message: off };
    // No agent is at work here, so they're the human's, and the gate after a rebase would delete them.
    const edited = await g.uncommittedFiles(st.dir);
    if (edited.length) return { kind: 'pause', message: `The worktree has uncommitted changes to ${g.firstTen(ticked(edited))}, which the next rebase or visit could undo. Finish or remove them, then resume: what's there becomes your own commit on the PR.` };
    const head = await g.head(st.dir);
    // A visit's work, or the human's commits at a pause. Only to an open PR: a merged one's branch may be deleted, and a push would bring it back.
    if (pr.headRefOid !== head && st.pushed !== head) {
      // The human's commits haven't been through it, nor has a rebase whose gate was cut off or failed.
      if (watch.gated !== head) {
        const gate = await gateToPush(st, cfg, stage);
        // A pass is pushed at the next poll, as the PR may have ended while the gate ran.
        return gate.ok ? undefined : { kind: 'event', feedback: [`The green gate fails on commits the PR doesn't have yet, so the driver hasn't pushed them. Some may be the human's own. To see them: \`git log -p ${pr.headRefOid.slice(0, 8)}..HEAD\`. Make the gate pass:\n\n${gate.reason}`] };
      }
      try {
        await push(st, head);
      } catch (e) {
        return { kind: 'pause', message: `Pushing failed: ${(e as Error).message}. Fix it and resume.` };
      }
      await save(st);
      await log(st, `pushed ${head.slice(0, 8)} to the PR`);
    }
    if (pr.headRefOid !== head) {
      if (pr.headRefOid === watch.rebasedFrom || (await g.isAncestor(st.dir, pr.headRefOid, head))) {
        // GitHub can lag a push by a few seconds, a forced one too. Its branch itself doesn't.
        const there = await originHead(st).then((sha) => ({ sha }), (e: Error) => ({ error: e.message }));
        if ('error' in there) return readFailed(`Asking origin for ${st.branch}`, there.error);
        if (there.sha !== pr.headRefOid) return;
        const at = there.sha.slice(0, 8);
        return { kind: 'pause', message: `Someone took commits back from ${st.branch} on origin, which is at ${at} again. The run is at ${head.slice(0, 8)}. To put them back, run \`git -C ${st.dir} push --force-with-lease=${st.branch}:${at} origin ${st.branch}\`. To drop them from the run too, run \`git -C ${st.dir} reset --hard ${at}\`. Then resume.` };
      }
      return { kind: 'pause', message: `The PR's head is ${pr.headRefOid.slice(0, 8)}, which this run doesn't have: someone else pushed to ${st.branch}. Bring it into the worktree, then resume.` };
    }
    delete watch.rebasedFrom;
    const fetch = await g.git(st.dir, ['fetch', '--quiet', 'origin', st.baseBranch]).then(() => '', (e: Error) => e.message);
    if (fetch) return readFailed(`Fetching ${st.baseBranch}`, fetch);
    const tip = (await g.git(st.dir, ['rev-parse', `refs/remotes/origin/${st.baseBranch}`])).trim();
    if (tip !== st.baseSha) {
      if (!(await g.isAncestor(st.dir, tip, head))) return rebaseOntoBase(st, cfg, stage, tip, head);
      // A human rebased the branch at a pause, or merged the base in.
      st.baseSha = tip;
      await save(st);
      await log(st, `${st.branch} already has ${st.baseBranch} at ${tip.slice(0, 8)}`);
    }
    // Inline comments aren't in gh's PR JSON, and REST pages every list. The two comment lists take `since`, so a
    // long-lived PR re-reads only what changed since the last look; reviews have no such filter, but are few.
    const since = watch.scannedAt ? ['--method', 'GET', '-f', `since=${new Date(Date.parse(watch.scannedAt) - 60_000).toISOString()}`] : [];
    const lists = await Promise.all([
      ghJson(st, ['api', `repos/{owner}/{repo}/pulls/${pr.number}/reviews`, '--paginate', '--slurp']),
      ghJson(st, ['api', `repos/{owner}/{repo}/pulls/${pr.number}/comments`, '--paginate', '--slurp', ...since]),
      ghJson(st, ['api', `repos/{owner}/{repo}/issues/${pr.number}/comments`, '--paginate', '--slurp', ...since]),
    ]);
    const user = viewer ? undefined : await ghJson(st, ['api', 'user']);
    viewer ??= user?.json?.login;
    const bad = lists.find((l) => !Array.isArray(l.json)) ?? (viewer ? undefined : user);
    if (bad) return readFailed("Reading the PR's comments with gh", bad.output);
    ghFailures = 0;
    // Noted only once the whole read succeeded, so a failed read re-reads from before it next time.
    watch.scannedAt = new Date().toISOString();
    const [reviews, inline, convo] = lists.map((l) => (l.json as any[][]).flat());
    const w = callsFor({ pr, reviews, inline, convo, viewer: viewer! }, watch, stage.id);
    // Given to this visit, so no later one answers them again.
    if (w?.kind === 'event') watch.seen = [...(watch.seen ?? []), ...w.given];
    return w;
  };
  for (;; await sleep(cfg.limits.watchSec * 1000)) {
    const w = await look();
    if (w) return w;
  }
}

/** Freezes the config and prompts and gets a new worktree ready for the first stage, or pauses the run. */
export const setUp = (st: RunState, cfg: Config) => awake(() => prepare(st, cfg));

async function prepare(st: RunState, cfg: Config) {
  await freezeConfig(st.id, cfg);
  await freezePrompts(st.id);
  const fail = (message: string) => pause(st, { kind: 'escalation', message });
  if (cfg.setupReadyFile) {
    const file = join(st.dir, cfg.setupReadyFile);
    const timeoutSec = cfg.setupTimeoutSec ?? 900;
    const until = Date.now() + timeoutSec * 1000;
    await log(st, `waiting for the workspace setup script (${cfg.setupReadyFile})`);
    while (!existsSync(file)) {
      if (Date.now() > until) return fail(`The workspace setup script didn't finish within ${timeoutSec}s (no ${file}). Check the "Workspace Setup" terminal in Paradev.`);
      await sleep(3000);
    }
  }
  if (cfg.setup) {
    await log(st, `setup: ${cfg.setup}`);
    const r = await g.sh(cfg.setup, st.dir);
    const file = await saveArtifact(st, 'setup.log', r.output);
    if (r.code !== 0) return fail(`Setup \`${cfg.setup}\` failed (exit ${r.code}). Full log: ${file}. Last lines:\n\n\`\`\`\n${g.tail(r.output, 40)}\n\`\`\``);
  }
  const dirty = await g.changedFiles(st.dir, 'HEAD');
  if (dirty.length) {
    return fail(`Setup left files that aren't ignored, so every stage's write policy would reject them: ${g.firstTen(ticked(dirty))}. Make setup write only ignored files.`);
  }
  st.setupDone = true;
  await save(st);
}

export async function drive(st: RunState, cfg: Config) {
  const maxAttempts = cfg.limits.maxAttemptsPerStage;
  // Its default is here, not in defaults.json, because the frozen config of a run already under way doesn't have it.
  const maxRounds = cfg.limits.maxReviewRounds ?? 4;
  const maxRuns = cfg.limits.maxTransitions;
  while (st.status === 'running') {
    const stage = stageOf(cfg, st.current);
    if (stage.human) {
      const last = st.history.findLast((h) => h.event === 'advance');
      const next = cfg.stages[cfg.stages.indexOf(stage) + 1]?.id;
      await pause(st, { kind: 'approval', message: `${stage.id}: approve to ${next ? `go on to ${next}` : 'finish the run'}.${last ? ` ${last.stage} summary: ${last.detail}` : ''}` });
      break;
    }
    if (stage.watch && !st.watch?.visiting) {
      const w = await watchPr(st, cfg, stage).catch((e): Watched => ({ kind: 'pause', message: `Driver error: ${(e as Error).stack ?? e}` }));
      if (w.kind === 'pause') {
        await pause(st, { kind: 'escalation', message: w.message });
        break;
      }
      if (w.kind === 'ended') {
        record(st, stage.id, 'advance', w.message);
        await log(st, w.message);
        await finish(st, w.message);
        break;
      }
      // Each event is a visit of its own: one commit, with a fresh budget.
      await enter(st, stage.id);
      st.watch!.visiting = { ci: w.ci };
      st.feedback = w.feedback;
    }
    if (st.transitions >= maxRuns) {
      await pause(st, { kind: 'escalation', message: `Hit the cap of ${maxRuns} stage runs (limits.maxTransitions) since the run started or was last resumed. It's probably looping: see \`${CMD} status ${st.id}\`. Resuming starts a fresh count.` });
      break;
    }
    st.transitions++;
    await log(st, `running ${stage.id} (attempt ${st.attempts + 1}/${maxAttempts}${st.reviewRounds ? `, revision ${st.reviewRounds}/${maxRounds}` : ''})`);
    await save(st);

    const outcome = await awake(() => runStage(st, cfg, stage)).catch((e): Outcome => ({ kind: 'escalate', reason: `Driver error: ${(e as Error).stack ?? e}` }));
    // Every other outcome is the author's to answer, or the end of its visit.
    if (outcome.kind !== 'escalate') delete st.authored;

    switch (outcome.kind) {
      case 'advance':
        await onAdvance(st, cfg, stage, outcome.summary);
        break;
      case 'retry':
        st.attempts++;
        record(st, stage.id, 'retry', outcome.reason);
        // Added, not replaced: a retry within a revision round still owes the reviewers their changes.
        st.feedback = [...st.feedback, outcome.reason];
        await log(st, `retry: ${oneLine(outcome.reason, 160)}`);
        if (st.attempts >= maxAttempts) {
          await pause(st, { kind: 'escalation', message: `${stage.id} failed ${st.attempts} attempts. Last: ${outcome.reason}` });
        }
        break;
      case 'revise':
        st.reviewRounds++;
        record(st, stage.id, 'revise', outcome.reason);
        st.feedback = [outcome.reason];
        await log(st, `revise (${st.reviewRounds}/${maxRounds}): ${oneLine(outcome.reason, 160)}`);
        if (st.reviewRounds >= maxRounds) {
          await pause(st, { kind: 'escalation', message: `${stage.id} went ${st.reviewRounds} review rounds without the reviewers accepting it. Last: ${outcome.reason}` });
        }
        break;
      case 'revert':
        if (stageOf(cfg, outcome.target).approveRevert) {
          await pause(st, {
            kind: 'approval',
            message: `${stage.id} wants to send the run back to ${outcome.target}: ${outcome.reason}`,
            pendingRevert: { target: outcome.target, reason: outcome.reason },
          });
          break;
        }
        await jumpTo(st, cfg, outcome.target, outcome.reason, 'revert');
        await log(st, `reverted ${stage.id} → ${outcome.target}`);
        break;
      case 'escalate':
        // A revision round's demands still stand, and so does what called for a watch stage's visit, which the watch
        // won't give again. A revert's reasons live on in the context's revisit section.
        st.feedback = st.reviewRounds || st.watch?.visiting ? [...st.feedback, outcome.reason] : [outcome.reason];
        await pause(st, { kind: 'escalation', message: outcome.reason });
        break;
    }
    await save(st);
  }
}
