import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, rm } from 'node:fs/promises';
import { join, resolve as resolvePath } from 'node:path';
import { promisify } from 'node:util';

/** `input` goes to its stdin. A list of files belongs there: thousands of names are more than a command line can hold. */
export async function git(dir: string, args: string[], env?: Record<string, string>, input = ''): Promise<string> {
  // Fetch and commit start a detached auto-maintenance, whose repack deletes loose objects a rebase may be writing.
  const run = promisify(execFile)('git', ['-C', dir, '-c', 'maintenance.auto=false', ...args], { maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } });
  // git can exit before it has read everything. Its exit status says why.
  run.child.stdin?.on('error', () => undefined).end(input);
  return run.then((r) => r.stdout, (e) => { throw Object.assign(new Error(`git ${args.join(' ')}: ${(e.stderr || e.message).trim()}`), { code: e.code }); });
}

export const head = async (dir: string) => (await git(dir, ['rev-parse', 'HEAD'])).trim();

/** Puts HEAD back on `branch` without touching the index or tree, so an agent's `git switch` can't take the run off it. */
export const attach = (dir: string, branch: string) => git(dir, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);

/** Back to `sha`, discarding tracked and untracked changes. Ignored files (.pipeline) survive. */
export async function resetHard(dir: string, sha: string) {
  await git(dir, ['reset', '--hard', sha]);
  await git(dir, ['clean', '-fd']);
}

const untrackedFiles = async (dir: string) =>
  (await git(dir, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);

/** Every path that differs from `base`: committed, staged, unstaged and untracked. `-z`: a quoted non-ASCII path matches no glob. */
export async function changedFiles(dir: string, base: string): Promise<string[]> {
  const tracked = (await git(dir, ['diff', '--name-only', '--no-renames', '-z', base])).split('\0').filter(Boolean);
  return [...new Set([...tracked, ...(await untrackedFiles(dir))])];
}

/** Tracked files that differ from HEAD. Not a submodule that's only dirty inside, which no reset cleans. */
export const editedFiles = async (dir: string) =>
  (await git(dir, ['diff', '--name-only', '--no-renames', '--ignore-submodules=dirty', '-z', 'HEAD'])).split('\0').filter(Boolean);

/** What `commitAll` would commit. */
export const uncommittedFiles = async (dir: string) => [...(await editedFiles(dir)), ...(await untrackedFiles(dir))];

export async function isClean(dir: string) {
  return (await git(dir, ['status', '--porcelain', '--untracked-files=all'])).trim() === '';
}

/** Commits everything, or nothing (false) when nothing is staged: an empty commit only clutters the PR. */
export async function commitAll(dir: string, message: string): Promise<boolean> {
  await git(dir, ['add', '-A']);
  // Not `status`: it lists a dirty submodule with nothing staged, and the commit would then fail.
  if (await gitTest(dir, ['diff', '--cached', '--quiet'])) return false;
  // No hooks at all: the driver runs the project's checks itself, and a hook failing or hanging here would
  // wedge the pipeline with no agent around to fix it. --no-verify alone still runs prepare-commit-msg.
  await git(dir, ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', message]);
  return true;
}

/** Commits everything in the worktree to `ref`, on top of HEAD. Through an index of its own, so the worktree, its index and its branch stay as they are. */
export async function saveCopy(dir: string, ref: string) {
  const index = resolvePath(dir, (await git(dir, ['rev-parse', '--git-path', 'index'])).trim());
  const env = { GIT_INDEX_FILE: `${index}.superpipe` };
  await copyFile(index, env.GIT_INDEX_FILE);
  try {
    await git(dir, ['add', '-A'], env);
    const tree = (await git(dir, ['write-tree'], env)).trim();
    const commit = (await git(dir, ['commit-tree', tree, '-p', 'HEAD', '-m', 'superpipe: the worktree before a resume'])).trim();
    await git(dir, ['update-ref', ref, commit]);
  } finally {
    await rm(env.GIT_INDEX_FILE, { force: true });
  }
}

/** Makes `paths` match `source` in the index and worktree, deleting those it lacks. Literal: `[id].vue` isn't a glob. */
export const restorePaths = (dir: string, source: string, paths: string[]) =>
  git(dir, ['--literal-pathspecs', 'restore', `--source=${source}`, '--staged', '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'], {}, paths.join('\0'));

/** Whether a rebase is stopped in this worktree, whoever started it. */
export async function rebasing(dir: string) {
  const dirs = await git(dir, ['rev-parse', '--git-path', 'rebase-merge', '--git-path', 'rebase-apply']);
  return dirs.trim().split('\n').some((d) => existsSync(resolvePath(dir, d)));
}

/**
 * One step of a rebase, with no hooks, as for the driver's commits, and no editor: continuing after a conflict opens
 * one for the commit's message. A step that stops on conflicts stays stopped. One that fails otherwise is aborted,
 * which puts the branch back where it was.
 */
async function rebaseStep(dir: string, args: string[]): Promise<{ error?: string; conflicts: string[] }> {
  try {
    await git(dir, ['-c', 'core.hooksPath=/dev/null', 'rebase', ...args], { GIT_EDITOR: 'true' });
    return { conflicts: [] };
  } catch (e) {
    const conflicts = (await git(dir, ['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
    if (!conflicts.length) await git(dir, ['rebase', '--abort']).catch(() => undefined);
    return { error: (e as Error).message, conflicts };
  }
}

export const rebaseOnto = (dir: string, onto: string, upstream: string) => rebaseStep(dir, ['--onto', onto, upstream]);

export const rebaseContinue = (dir: string) => rebaseStep(dir, ['--continue']);

/** Every index entry, by path, unmerged stages included: a conflict stop's index, which `write-tree` can't save. */
export async function indexEntries(dir: string): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  for (const e of (await git(dir, ['ls-files', '--stage', '-z'])).split('\0').filter(Boolean)) {
    const path = e.slice(e.indexOf('\t') + 1);
    entries.set(path, entries.has(path) ? `${entries.get(path)}\n${e}` : e);
  }
  return entries;
}

/**
 * Puts every path but `keep` back as the stop `before` had it, in the index and the worktree, whether the turn edited,
 * staged, deleted or created it. Returns those paths.
 */
export async function restoreStop(dir: string, before: Map<string, string>, keep: string[]): Promise<string[]> {
  const after = await indexEntries(dir);
  const staged = [...new Set([...before.keys(), ...after.keys()])].filter((p) => before.get(p) !== after.get(p));
  const edited = (await git(dir, ['diff', '--name-only', '-z'])).split('\0');
  const created = (await git(dir, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0');
  const paths = [...new Set([...staged, ...edited, ...created])].filter((p) => p && !keep.includes(p));
  if (!paths.length) return [];
  await git(dir, ['update-index', '--force-remove', '-z', '--stdin'], {}, paths.join('\0'));
  // Only merged entries: a path with unmerged stages is a conflicted one, which `keep` has.
  const back = paths.filter((p) => before.has(p));
  await git(dir, ['update-index', '-z', '--index-info'], {}, back.map((p) => `${before.get(p)}\0`).join(''));
  await git(dir, ['checkout-index', '--force', '-z', '--stdin'], {}, back.join('\0'));
  for (const p of paths.filter((p) => !before.has(p))) await rm(join(dir, p), { force: true });
  return paths;
}

/** A git command whose exit status is the answer: 0 is yes, 1 is no. */
const gitTest = (dir: string, args: string[]) => git(dir, args).then(() => true, (e) => { if (e.code === 1) return false; throw e; });

/** Whether `a` is `b` or an ancestor of it. A commit this repo doesn't have is neither. */
export const isAncestor = (dir: string, a: string, b: string) => gitTest(dir, ['merge-base', '--is-ancestor', a, b]).catch(() => false);

/** Whether git ignores `path`, which needn't exist yet. A tracked file counts as not ignored. */
export const isIgnored = (dir: string, path: string) => gitTest(dir, ['check-ignore', '-q', path]);

/** The main checkout of the repo `dir` is in. `dir` can be one of its folders, or in a linked worktree. */
export async function mainCheckout(dir: string) {
  const topOf = async (d: string) => (await git(d, ['rev-parse', '--show-toplevel'])).trim();
  const top = await topOf(dir);
  const main = (await git(dir, ['worktree', 'list', '--porcelain'])).split('\n')[0].replace(/^worktree /, '');
  // For a bare repo or a submodule, git lists its git folder here, which isn't a checkout.
  return (await topOf(main).catch(() => top)) === main ? main : top;
}

export async function defaultBranch(dir: string) {
  try {
    return (await git(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).trim().replace(/^origin\//, '');
  } catch {
    return 'main';
  }
}

const COMMAND_LIMIT_MS = Number(process.env.PIPELINE_COMMAND_LIMIT_MS ?? 30 * 60 * 1000);
// Only a command output's tail is ever shown or logged, so a chatty one can't grow the driver's memory without bound.
const OUTPUT_KEEP = 8 << 20;
const running = new Set<ChildProcess>();

/** To the shell and everything it started: a signal to the shell alone leaves those running, with its output still open. */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals) {
  try { process.kill(-child.pid!, signal); } catch { /* it has already ended */ }
}

// In a group of their own, commands outlive this process and miss the terminal's Ctrl-C. SIGTERM, because a shell's
// background jobs ignore SIGINT.
process.on('exit', () => running.forEach((child) => signalGroup(child, 'SIGTERM')));

export function sh(cmd: string, cwd: string): Promise<{ code: number; output: string; killed: boolean }> {
  return new Promise((resolve) => {
    // OpenSpec stands down for CI=true only, not CI=1.
    const child = spawn('/bin/sh', ['-c', cmd], { cwd, detached: true, env: { ...process.env, CI: '1', FORCE_COLOR: '0', OPENSPEC_TELEMETRY: '0' } });
    running.add(child);
    let output = '', killed = false;
    const keep = (d: Buffer) => { output += d; if (output.length > OUTPUT_KEEP) output = output.slice(-OUTPUT_KEEP); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      killed = true;
      output += `\n[driver] killed after ${COMMAND_LIMIT_MS / 1000}s`;
      signalGroup(child, 'SIGKILL');
      // A daemon that left the group can still hold these open, and 'close' waits for them.
      child.stdout.destroy();
      child.stderr.destroy();
    }, COMMAND_LIMIT_MS);
    const done = (code: number) => { clearTimeout(timer); running.delete(child); resolve({ code, output, killed }); };
    child.on('close', (code) => done(code ?? 1));
    child.on('error', (e) => { output += String(e); done(127); });
  });
}

export const tail = (s: string, lines: number) => s.split('\n').slice(-lines).join('\n');

/** For a list with no bound: a Python .venv is thousands of files, which would crowd out the rest of a message. */
export const firstTen = (files: string[]) => files.slice(0, 10).join(', ') + (files.length > 10 ? ` and ${files.length - 10} more` : '');
