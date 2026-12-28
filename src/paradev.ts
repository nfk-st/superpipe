/**
 * Thin wrapper over the `paradev` CLI (beta). Every command that takes --local gets it: several default to the cloud
 * when the account has cloud workspaces.
 */
import { execFile } from 'node:child_process';
import type { AgentSpec } from './types.ts';

export const BIN = process.env.PARADEV_BIN ?? 'paradev';

interface Raw { code: number; stdout: string; stderr: string }

function call(args: string[], timeoutMs = 120_000): Promise<Raw> {
  return new Promise((resolve) => {
    execFile(BIN, args, { maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && !stdout ? err.message : '')) });
    });
  });
}

async function plain(args: string[]): Promise<string> {
  const r = await call(args);
  if (r.code !== 0) throw new Error(`${BIN} ${args.join(' ')} exited ${r.code}: ${r.stderr.trim().slice(0, 500)}`);
  return r.stdout;
}

const json = async <T>(args: string[]) => JSON.parse(await plain([...args, '--json'])) as T;

export async function projectsList(): Promise<Array<{ id: string; path: string }>> {
  return json(['projects', 'list', '--local']);
}

/** The agents this machine's Paradev can launch: a preset's row, or a custom one by its UUID. `args` may hold secrets. */
export async function agentsList(): Promise<Array<{ id: string; presetId: string; label: string; command: string; args: string[] }>> {
  return json(['agents', 'list', '--local']);
}

/** Adds a local repo to Paradev as a new project, without cloning it. */
export async function projectsCreate(o: { name: string; path: string }): Promise<string> {
  // { projectId, repoPath, created } from paradev 2.0.11 (18 Dec), though `projects list` calls the same id `id`.
  const r = await json<any>(['projects', 'create', '--local', '--name', o.name, '--import', o.path]);
  const id = r?.projectId;
  if (!id) throw new Error(`Couldn't find a project id in: ${JSON.stringify(r).slice(0, 300)}`);
  return id;
}

export async function workspaceCreate(o: {
  projectId: string; name: string; branch: string; baseBranch: string;
}): Promise<{ id: string; alreadyExists: boolean }> {
  const r = await json<any>([
    'workspaces', 'create', '--local',
    '--project', o.projectId, '--name', o.name,
    '--branch', o.branch, '--base-branch', o.baseBranch, '--skip-branch-prefix',
  ]);
  const id = r?.workspace?.id;
  if (!id) throw new Error(`Couldn't find a workspace id in: ${JSON.stringify(r).slice(0, 300)}`);
  return { id, alreadyExists: Boolean(r?.alreadyExists) };
}

/**
 * Not through `--field`: CLI 1.39 turns on --json when it sees an agent env var (CLAUDECODE, CI, …), and --json
 * overrides --field, so a driver launched from an agent shell got the whole object.
 */
export async function workspaceField(id: string, field: string): Promise<string> {
  const ws = await json<Record<string, unknown>>(['workspaces', 'get', id, '--local']);
  const v = ws[field];
  if (typeof v !== 'string') throw new Error(`No string ${field} in: ${JSON.stringify(ws).slice(0, 300)}`);
  return v;
}

/** Paradev opened the agent as a chat, which has no terminal to read or nudge. Every retry would open another. */
export class ChatSessionError extends Error {}

export async function agentsCreate(o: AgentSpec & { workspaceId: string; prompt: string }) {
  const args = ['agents', 'create', '--local', '--workspace', o.workspaceId, '--agent', o.agent, '--prompt', o.prompt];
  if (o.model) args.push('--model', o.model);
  if (o.effort) args.push('--effort', o.effort);
  const r = await json<{ kind: 'terminal' | 'chat'; sessionId: string }>(args);
  if (r.kind !== 'chat') return r;
  // From Paradev 2.0.17, `agents create` opens a chat when the account's chat setting is on, and no flag overrides it.
  const closed = await plain(['sessions', 'close', '--local', '--workspace', o.workspaceId, '--session', r.sessionId]).then(() => true, () => false);
  throw new ChatSessionError(`Paradev opened ${o.agent} as a chat, which superpipe can't supervise. `
    + (closed ? '' : `Closing that chat failed, so it may still be working: close session ${r.sessionId} in Paradev. `)
    + 'Turn off chat in Paradev\'s Settings → Behavior, then resume.');
}

export type AgentState = 'starting' | 'working' | 'blocked' | 'idle';
type Waited = { ok: true; state: AgentState } | { ok: false; stderr: string };

async function waited(args: string[], until: string, timeoutSec: number): Promise<Waited> {
  const secs = Math.max(1, Math.floor(timeoutSec));
  const r = await call([...args, '--until', until, '--timeout', String(secs), '--json'], (secs + 60) * 1000);
  if (r.code !== 0) return { ok: false, stderr: r.stderr };
  return { ok: true, state: JSON.parse(r.stdout).state };
}

/**
 * Blocks until the agent reaches `until`. `settled` = finished its turn OR needs input,
 * so callers must check the state. Exits non-zero on timeout and when the agent exits;
 * `ok: false` covers both, use agentsExplain to tell them apart.
 */
export async function agentsWait(workspaceId: string, terminalId: string, until: 'settled' | 'working', timeoutSec: number): Promise<Waited> {
  return waited(['agents', 'wait', '--local', '--workspace', workspaceId, '--terminal', terminalId], until, timeoutSec);
}

/**
 * Sends the agent a message, then blocks until it settles after it. terminalsSend and then agentsWait can't do that:
 * for about 0.2s after a send, Paradev 2.0.23 still shows the state from before it, so the wait answers at once.
 * Also exits non-zero if the agent hasn't reacted within 10s, though the message was sent.
 */
export async function terminalsSendAndWait(workspaceId: string, terminalId: string, text: string, timeoutSec: number): Promise<Waited> {
  return waited(['terminals', 'send', '--local', '--workspace', workspaceId, '--terminal', terminalId, '--text', text, '--wait'], 'settled', timeoutSec);
}

export async function agentsExplain(workspaceId: string, terminalId: string) {
  return json<{
    state: AgentState | 'exited' | 'none'; because: string;
  }>(['agents', 'explain', '--local', '--workspace', workspaceId, '--terminal', terminalId]);
}

/** Only live terminals: one whose program has exited isn't listed. */
export async function terminalsList(workspaceId: string) {
  return (await json<{ sessions: Array<{ terminalId: string }> }>(['terminals', 'list', '--local', '--workspace', workspaceId])).sessions;
}

export async function terminalsRead(workspaceId: string, terminalId: string): Promise<string> {
  const r = await json<{ text: string }>(['terminals', 'read', '--local', '--workspace', workspaceId,
    '--terminal', terminalId, '--max-lines', '80']);
  return r.text;
}

let waitSupported: boolean | undefined;
/** `agents wait`/`explain` arrived after CLI 1.37. Detected once from `agents --help`. */
export async function hasAgentsWait(): Promise<boolean> {
  if (waitSupported === undefined) {
    const r = await call(['agents', '--help']);
    waitSupported = /^\s+wait\b/m.test(r.stdout + r.stderr);
  }
  return waitSupported;
}

export async function terminalsSend(workspaceId: string, terminalId: string, text: string) {
  await plain(['terminals', 'send', '--local', '--workspace', workspaceId, '--terminal', terminalId, '--text', text]);
}

export async function terminalsClose(workspaceId: string, terminalId: string) {
  await plain(['terminals', 'close', '--local', '--workspace', workspaceId, '--terminal', terminalId]);
}

/** Best effort: a failed notification must never break the run. */
export async function notify(title: string, body: string, target: { workspaceId: string; terminalId?: string }) {
  const args = ['notifications', 'show', title, '--body', body, '--sound', '--workspace', target.workspaceId];
  if (target.terminalId) args.push('--terminal', target.terminalId);
  await call(args).catch(() => undefined);
}
