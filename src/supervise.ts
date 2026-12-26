/**
 * Watches one agent until it writes a valid verdict, gives up, or dies.
 *
 * Two strategies, picked per agent:
 * - wait:    `paradev agents wait` (CLI after 1.37), for agents that report state
 *            through Paradev's hooks. Event-driven, and can see "waiting for input".
 * - polling: CLI 1.37, and any agent that reports no state (a custom row such as
 *            `exec opencode run`). `agents wait` only returns for those when the
 *            process exits, so a hang would sit out the stage timeout. Polls for the
 *            verdict file, checks `terminals list` for an exited process, and treats
 *            a screen that hasn't changed for stallSec as idle. Safe because
 *            Paradev's presets launch every agent with permission prompts bypassed,
 *            so a quiet screen is never a prompt.
 *
 * Either way the verdict file is the source of truth.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import * as sup from './paradev.ts';
import { tail } from './git.ts';
import type { Verdict } from './types.ts';

export type AgentResult =
  | { kind: 'verdict'; verdict: Verdict }
  /** fatal: retrying won't help (quota, auth) or isn't safe (the agent may still be working), so the driver escalates instead. */
  | { kind: 'fail'; reason: string; fatal?: boolean };

export interface SuperviseOpts {
  workspaceId: string;
  terminalId: string;
  label: string;
  stage: string;
  /** The stages this agent may revert to. Any other target is an invalid verdict, so the agent gets to correct it. */
  targets: string[];
  verdictAbs: string;
  /** Sent once if the agent goes idle without a verdict. */
  nudgeText: string;
  /** Sent once if the verdict file is malformed. */
  invalidText: (error: string) => string;
  timeoutSec: number;
  humanWaitSec: number;
  stallSec: number;
  /** The agent talks with a human, so stopping to wait is expected: no nudge, no stall check, and no answer pauses the run. */
  interactive?: boolean;
  /** The operator's own, added to FATAL_PHRASES: other vendors' words for a spent quota or a lost login. */
  fatalPhrases: string[];
  log: (msg: string) => Promise<void>;
  /** Wait strategy only: the agent is asking for input. */
  onBlocked: () => Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Between looks at a polled agent, and before a failed `agents wait` is tried again. */
const POLL_MS = Number(process.env.PIPELINE_POLL_MS ?? 5000);

/**
 * The agent CLIs' own words for a spent quota or a lost login: retrying is pointless until a human sorts out the account.
 * Whole phrases only, because the repos' own output is full of billing, 401, quota and rate-limit words.
 */
const FATAL_PHRASES = [
  // Claude Code 2.1.328's binary. 2.1.358's "you've hit your" ends in limit, usage limit, session limit or monthly spend
  // limit, and a per-model one reads "You've hit your Fable limit · resets …".
  'usage limit reached', "you're out of extra usage", 'please run /login', "you've hit your",
  'fix external api key', 'fix external auth token',
  // Codex 0.167.2's binary
  'hit your usage limit', 'check your plan and billing details', 'your access token could not be refreshed', 'run codex login again',
  // Z.ai, for GLM
  'weekly/monthly limit exhausted',
];

function failFrom(o: Pick<SuperviseOpts, 'label' | 'fatalPhrases'>, what: string, screen: string): AgentResult {
  const out = tail(screen.trim(), 20);
  const fatal = [...FATAL_PHRASES, ...o.fatalPhrases].some((p) => out.toLowerCase().includes(p.toLowerCase()));
  return {
    kind: 'fail',
    fatal,
    reason: `${o.label} ${what}.${fatal ? ' This looks like a quota or account problem, so it was not retried.' : ''}${out ? `\nLast output:\n\`\`\`\n${out}\n\`\`\`` : ''}`,
  };
}

/** A human who never answered: relaunching would only start the conversation over, so the run pauses instead. */
const noAnswer = (r: AgentResult): AgentResult => (r.kind === 'fail' ? { ...r, fatal: true } : r);

const filled = (s: unknown) => typeof s === 'string' && s.trim() !== '';

export async function readVerdict(file: string, stage: string, targets: string[]):
  Promise<{ kind: 'missing' } | { kind: 'invalid'; error: string } | { kind: 'ok'; verdict: Verdict; reasonFilled: boolean }> {
  if (!existsSync(file)) return { kind: 'missing' };
  let v: any;
  try { v = JSON.parse(await readFile(file, 'utf8')); } catch (e) { return { kind: 'invalid', error: `not valid JSON (${(e as Error).message})` }; }
  // An advance's summary carries its substance; only a revert or a block needs a reason of its own.
  const reasonFilled = v?.verdict === 'advance' && !filled(v?.reason) && filled(v?.summary);
  if (reasonFilled) v.reason = v.summary;
  const errs: string[] = [];
  if (v?.stage !== stage) errs.push(`"stage" must be "${stage}"`);
  if (!['advance', 'revert', 'blocked'].includes(v?.verdict)) errs.push('"verdict" must be advance, revert or blocked');
  if (v?.verdict === 'revert' && !targets.includes(v?.target)) {
    errs.push(targets.length ? `"target" must be one of ${targets.join(', ')} for a revert` : 'this stage has no stage to revert to; use "blocked" if you can\'t go on');
  }
  if (!filled(v?.summary)) errs.push('"summary" must be a non-empty string');
  if (!filled(v?.reason)) errs.push('"reason" must be a non-empty string');
  return errs.length ? { kind: 'invalid', error: errs.join('; ') } : { kind: 'ok', verdict: v, reasonFilled };
}

async function accepted(o: SuperviseOpts, v: { verdict: Verdict; reasonFilled: boolean }): Promise<AgentResult> {
  if (v.reasonFilled) await o.log(`${o.label}'s advance had no "reason"; using its summary`);
  return { kind: 'verdict', verdict: v.verdict };
}

export async function supervise(o: SuperviseOpts): Promise<AgentResult> {
  if (!(await sup.hasAgentsWait())) return byPolling(o);
  if (await reportsState(o)) return byWait(o);
  await o.log(`${o.label} reports no state hooks; watching its screen`);
  return byPolling(o);
}

/** Hooked agents leave "none" within ~2s of launch on 1.39; a slower one just falls back to polling. */
async function reportsState(o: SuperviseOpts): Promise<boolean> {
  const until = Date.now() + Number(process.env.PIPELINE_STATE_GRACE_MS ?? 15_000);
  for (;;) {
    const ex = await sup.agentsExplain(o.workspaceId, o.terminalId).catch(() => null);
    if (ex && ex.state !== 'none') return true;
    const left = until - Date.now();
    if (left <= 0) return false;
    await sleep(Math.min(1000, left));
  }
}

const screenOf = (o: SuperviseOpts) => sup.terminalsRead(o.workspaceId, o.terminalId, 80).catch(() => '');

// ──────────────── polling (CLI 1.37, or an agent with no state hooks) ────────────────

async function byPolling(o: SuperviseOpts): Promise<AgentResult> {
  // With no state to tell the agent's time from the human's, an interactive agent gets both budgets at once.
  const deadline = Date.now() + (o.timeoutSec + (o.interactive ? o.humanWaitSec : 0)) * 1000;
  let nudged = false, invalidNudged = false;
  let lastScreen = '', lastChange = Date.now();

  for (let tick = 1; ; tick++) {
    await sleep(POLL_MS);

    const v = await readVerdict(o.verdictAbs, o.stage, o.targets);
    if (v.kind === 'ok') return accepted(o, v);
    if (v.kind === 'invalid' && !invalidNudged) {
      invalidNudged = true;
      await o.log(`invalid verdict (${v.error}); asking for a rewrite`);
      await sup.terminalsSend(o.workspaceId, o.terminalId, o.invalidText(v.error)).catch(() => undefined);
      lastChange = Date.now();
      continue;
    }
    // A rewrite takes longer than a poll, so a verdict that's still invalid fails the turn only once the turn has ended.
    const ended = (how: string) => (v.kind === 'invalid' ? `wrote an invalid verdict twice: ${v.error}` : how);

    if (Date.now() >= deadline) {
      if (o.interactive) return noAnswer(failFrom(o, ended(`talked for ${o.timeoutSec + o.humanWaitSec}s without writing a verdict`), await screenOf(o)));
      return failFrom(o, ended(`ran past its ${o.timeoutSec}s limit without writing a verdict`), await screenOf(o));
    }

    // Has the process ended? (`opencode run` exits when done; TUIs stay open.)
    if (tick % 3 === 0) {
      const sessions = await sup.terminalsList(o.workspaceId).catch(() => null);
      const s = sessions?.find((x) => x.terminalId === o.terminalId);
      if (sessions && (!s || s.exited)) {
        const late = await readVerdict(o.verdictAbs, o.stage, o.targets);
        if (late.kind === 'ok') return accepted(o, late);
        return failFrom(o, ended(`exited${s ? ` with code ${s.exitCode}` : ''} without writing a verdict`), await screenOf(o));
      }
    }

    // Has the screen stopped changing? Claude's and Codex's spinners keep it moving while they
    // work. `opencode run` prints nothing until a tool call finishes, so a long silent command
    // reads as a stall. An interactive agent's quiet screen is it waiting for the human, until it has written a verdict.
    if ((!o.interactive || v.kind === 'invalid') && tick % 4 === 0) {
      const screen = await screenOf(o);
      if (screen !== lastScreen) {
        lastScreen = screen;
        lastChange = Date.now();
      } else if (Date.now() - lastChange >= o.stallSec * 1000) {
        if (nudged || v.kind === 'invalid') return failFrom(o, ended('went idle twice without writing a verdict'), screen);
        nudged = true;
        await o.log(`${o.label} idle ${o.stallSec}s with no verdict; nudging`);
        await sup.terminalsSend(o.workspaceId, o.terminalId, o.nudgeText).catch(() => undefined);
        lastChange = Date.now();
      }
    }
  }
}

// ───────────────────────── agents wait (newer CLI) ─────────────────────────

/** Fatal, as the agent may still be working, and a retry would launch another beside it. */
const waitKeepsFailing = (stderr: string): AgentResult => ({ kind: 'fail', fatal: true, reason: `paradev agents wait keeps failing: ${stderr.trim().slice(0, 300)}` });

/**
 * Waits until an agent that stopped for the human works again or has written its verdict. Otherwise returns why not.
 * Only a wait that ran its full time means no answer: sooner, the agent has exited or the call itself failed.
 */
async function waitForHuman(o: SuperviseOpts): Promise<AgentResult | undefined> {
  const until = Date.now() + o.humanWaitSec * 1000;
  for (let failures = 0; ;) {
    // Not `settled`, which returns at once while the agent is blocked.
    const w = await sup.agentsWait(o.workspaceId, o.terminalId, { until: 'working', timeoutSec: (until - Date.now()) / 1000 });
    if (w.ok || existsSync(o.verdictAbs)) return;
    // A second early, since agentsWait rounds its timeout down to whole seconds.
    if (Date.now() >= until - 1000) return { kind: 'fail', reason: `${o.label} waited for input for ${o.humanWaitSec}s with no answer` };
    const ex = await sup.agentsExplain(o.workspaceId, o.terminalId).catch(() => null);
    if (ex?.state === 'exited') return failFrom(o, `exited while it waited for input (${ex.because})`, await screenOf(o));
    if (++failures > 5) return waitKeepsFailing(w.stderr);
    await o.log(`paradev agents wait failed while ${o.label} waits for you; trying again`);
    await sleep(POLL_MS);
  }
}

async function byWait(o: SuperviseOpts): Promise<AgentResult> {
  let deadline = Date.now() + o.timeoutSec * 1000;
  let nudged = false, invalidNudged = false, flaky = 0;
  let message: string | undefined;

  for (;;) {
    const remaining = () => (deadline - Date.now()) / 1000;
    if (remaining() <= 0) return failFrom(o, `ran past its ${o.timeoutSec}s limit without writing a verdict`, await screenOf(o));
    const sent = message === undefined ? undefined : await sup.terminalsSendAndWait(o.workspaceId, o.terminalId, message, remaining());
    message = undefined;
    // A send that failed may only mean the agent is slow to react, so wait on it as usual.
    const w = sent?.ok ? sent : await sup.agentsWait(o.workspaceId, o.terminalId, { until: 'settled', timeoutSec: remaining() });

    const v = await readVerdict(o.verdictAbs, o.stage, o.targets);
    if (v.kind === 'ok') return accepted(o, v);
    if (v.kind === 'invalid') {
      if (invalidNudged) return { kind: 'fail', reason: `${o.label} wrote an invalid verdict twice: ${v.error}` };
      invalidNudged = true;
      await o.log(`invalid verdict (${v.error}); asking for a rewrite`);
      message = o.invalidText(v.error);
      continue;
    }

    if (!w.ok) {
      const ex = await sup.agentsExplain(o.workspaceId, o.terminalId).catch(() => null);
      if (ex?.state === 'exited') return failFrom(o, `exited without a verdict (${ex.because})`, await screenOf(o));
      if (Date.now() >= deadline) {
        const why = ex?.state === 'none' ? ` Paradev never received a state hook from it (${ex.because}).` : '';
        return failFrom(o, `ran past its ${o.timeoutSec}s limit without writing a verdict.${why}`, await screenOf(o));
      }
      if (++flaky > 5) return waitKeepsFailing(w.stderr);
      await sleep(POLL_MS);
      continue;
    }
    flaky = 0;

    // An interactive agent that ends its turn is waiting for the human's reply, as much as one that's blocked.
    if (w.state === 'blocked' || (o.interactive && w.state === 'idle')) {
      if (!o.interactive) await o.onBlocked();
      const t0 = Date.now();
      const gaveUp = await waitForHuman(o);
      if (gaveUp) return o.interactive ? noAnswer(gaveUp) : gaveUp;
      deadline += Date.now() - t0;
      continue;
    }

    if (w.state === 'idle') {
      if (nudged) return failFrom(o, 'ended its turn twice without writing a verdict', await screenOf(o));
      nudged = true;
      await o.log(`${o.label} went idle with no verdict; nudging`);
      message = o.nudgeText;
    }
  }
}
