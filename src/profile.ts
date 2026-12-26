/**
 * Getting a profile right and sharing it: build has the operator's agent write one, check runs it the way a run would,
 * export prints the one superpipe would use for a repo, and import saves one into the operator's own folder.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import picomatch from 'picomatch';
import { checkProfileKeys, CMD, findProfile, isObject, operatorConfig, PERSONAL_REPOS, profileTarget, readJson, remoteKey, remoteSlug, resolveConfig, SUPERPIPE_HOME } from './config.ts';
import * as g from './git.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHECKS = join(SUPERPIPE_HOME, 'checks');

const readIfExists = (file: string) => (existsSync(file) ? readFile(file, 'utf8') : Promise.resolve(undefined));

/** The operator's agent writes or revises the repo's profile with the operator at the keyboard, then the profile is checked. */
export async function buildProfile(repo: string) {
  const origin = (await g.git(repo, ['remote', 'get-url', 'origin']).catch((e: Error) => {
    throw new Error(`A profile is matched by the repo's origin remote, and ${repo} has none: ${e.message}`);
  })).trim();
  const target = await profileTarget(origin);
  const current = await findProfile(repo).catch(() => undefined);
  const lastCheck = join(CHECKS, `${remoteSlug(origin)}.log`);
  const prompt = [
    `Write the profile to: ${target}`,
    `superpipe's reference, whose "Profiles" section documents every field: ${join(ROOT, 'docs', 'reference.md')}`,
    ...(current ? [`Start from the current profile: ${current.file}`] : []),
    ...(existsSync(lastCheck) ? [`The last \`${CMD} profile check\` failed. Its log: ${lastCheck}`] : []),
    '',
    await readFile(join(ROOT, 'prompts', 'profile.md'), 'utf8'),
  ].join('\n');

  await mkdir(PERSONAL_REPOS, { recursive: true });
  const before = await readIfExists(target);
  const agent = (await operatorConfig()).profileAgent ?? 'claude';
  if (typeof agent !== 'string') throw new Error(`profileAgent must name a command, such as "codex", and it's ${JSON.stringify(agent)}.`);
  await new Promise<void>((resolve, reject) => {
    // No --add-dir for the profile folder: it opens Claude Code on a trust prompt of its own. Claude asks once, when it writes, and so does Codex.
    const child = spawn(agent, [prompt], { cwd: repo, stdio: 'inherit' });
    child.on('error', (e) => reject(new Error(`Couldn't start ${agent}: ${e.message}. Building a profile needs ${agent} on your PATH.`)));
    child.on('close', () => resolve());
  });

  const after = await readIfExists(target);
  if (after === undefined || after === before) throw new Error(`${agent} didn't write or change ${target}. To check it as it is, run \`${CMD} profile check\`.`);
  const written = await readJson(target);
  if (typeof written.remote !== 'string' || remoteKey(written.remote) !== remoteKey(origin)) {
    throw new Error(`${target} has remote ${JSON.stringify(written.remote)}, but this repo's origin is ${origin}.`);
  }
  console.log(`\nWrote ${target}. Checking it.\n`);
  await checkProfile(repo);
}

export async function exportProfile(repo: string) {
  const { profile } = await findProfile(repo);
  console.log(JSON.stringify(profile, null, 2));
}

export async function importProfile(file: string) {
  const parsed = await readJson(file);
  if (!isObject(parsed) || typeof parsed.remote !== 'string') throw new Error(`${file} isn't a profile: it needs a "remote" string.`);
  checkProfileKeys(file, parsed);
  const target = await profileTarget(parsed.remote);
  const existed = existsSync(target);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, `${JSON.stringify(parsed, null, 2)}\n`);
  console.log(`${existed ? 'Replaced' : 'Saved'} ${target}`);
  // A profile's setup and commands run in a shell, so an imported profile is code from whoever wrote it.
  const { setup, commands, stages } = parsed as any;
  const runs = [setup, commands?.test, commands?.checks, ...Object.values(stages ?? {}).map((s: any) => s?.checks)].flat()
    .filter((c) => typeof c === 'string' && c.trim());
  if (runs.length) console.log(`It will run these shell commands, at profile check or in a run. Import only one you trust:\n${runs.map((c) => `  ${c}`).join('\n')}`);
}

/** Also clears what a check killed mid-run leaves: a registered worktree, a bare folder, or a registration whose folder is gone. */
async function clearWorktree(repo: string, dir: string) {
  if (existsSync(dir)) await g.git(repo, ['worktree', 'remove', '--force', dir]).catch(() => rm(dir, { recursive: true, force: true }));
  await g.git(repo, ['worktree', 'prune']);
}

/**
 * Runs the profile's setup, test and checks in a fresh worktree of the base branch, as a run would.
 * Not the main checkout: its gitignored build output can hide a step that setup is missing.
 */
export async function checkProfile(repo: string) {
  const cfg = await resolveConfig(repo);
  const dir = join(CHECKS, remoteSlug(await g.git(repo, ['remote', 'get-url', 'origin'])));
  const logFile = `${dir}.log`;
  const base = cfg.ship?.baseBranch ?? (await g.defaultBranch(repo));
  // A run forks from origin's base, which start fast-forwards the local one to.
  const ref = await g.git(repo, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`]).then(() => `origin/${base}`, () => base);
  console.log(`Profile ${cfg.profile}`);
  console.log("Not covered: a re-run of a failing test command, stages.<stage>.checks, and the repo's own Paradev setup script.");
  await mkdir(CHECKS, { recursive: true });
  await rm(logFile, { force: true });
  await clearWorktree(repo, dir);
  await g.git(repo, ['worktree', 'add', '--detach', dir, ref]);
  try {
    console.log(`Worktree ${dir} at ${ref} (${(await g.head(dir)).slice(0, 8)})`);
    // A run's {base} is where it forked, and its work sits on top. Here the base's own last commit stands in for that work.
    const baseSha = await g.git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD~1']).then((s) => s.trim(), () => g.head(dir));
    const isTest = picomatch(cfg.paths.tests, { dot: true });
    const tests = (await g.git(dir, ['ls-files', '-z'])).split('\0').filter((f) => f && isTest(f)).length;
    console.log(tests ? `paths.tests matches ${tests} tracked file(s)` : 'Warning: paths.tests matches no tracked file. Check it against where the repo keeps its tests.');
    if (cfg.setupReadyFile) console.warn(`Warning: skipping setupReadyFile (${cfg.setupReadyFile}). It waits for Paradev's own setup script, which doesn't run here.`);
    const run = async (cmd: string) => {
      // Before, not after: g.sh holds the output until the command ends, and setup can take minutes.
      console.log(`→ ${cmd}`);
      const t0 = Date.now();
      const r = await g.sh(cmd, dir);
      const secs = Math.round((Date.now() - t0) / 1000);
      if (r.code === 0) return console.log(`  passed in ${secs}s`);
      await writeFile(logFile, r.output);
      throw new Error(`\`${cmd}\` failed (exit ${r.code}) after ${secs}s. Full log: ${logFile}. Last lines:\n\n${g.tail(r.output, 40)}`);
    };
    if (cfg.setup) await run(cfg.setup);
    const dirty = await g.changedFiles(dir, 'HEAD');
    if (dirty.length) throw new Error(`Setup left files that aren't ignored, so every stage's write policy would reject them: ${g.firstTen(dirty)}. Make setup write only ignored files.`);
    for (const cmd of [cfg.commands.test, ...(cfg.commands.checks ?? [])]) {
      await run(cmd.replaceAll('{base}', baseSha));
      const edited = await g.editedFiles(dir);
      if (edited.length) throw new Error(`\`${cmd}\` edited tracked files, and a gate fails a command that does: ${g.firstTen(edited)}. Use a command that only checks.`);
    }
    console.log('\nProfile check passed.');
  } finally {
    await clearWorktree(repo, dir);
  }
}
