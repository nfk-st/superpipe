import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { parseArgs, promisify, stripVTControlCharacters } from 'node:util';
import * as g from './git.ts';
import * as sup from './paradev.ts';
import { CMD, frozenConfig, readJson, resolveConfig, runDir } from './config.ts';
import { buildProfile, checkProfile, exportProfile, importProfile } from './profile.ts';
import { checkPrompts, checkRunExists, checkTarget, claimRun, drive, driverCommit, gh, labelOf, lineup, liveDriver, load, resume as resumeRun, save, setUp } from './driver.ts';
import { supervise } from './supervise.ts';
import { inbox } from './inbox.ts';
import type { AgentSpec, Config, RunState, Verdict } from './types.ts';

const USAGE = `
${CMD}                your runs, as an inbox (no arguments, in a terminal)
${CMD} start  --slug <name> --brief <file.md> [--repo <path>] [--branch <name>]
${CMD} resume <run-id> [--approve] [--note "..."] [--goto <stage>]
${CMD} steer  <run-id> --to <stage> [--approve] [--note "..."]
${CMD} status <run-id>
${CMD} log    <run-id> [--verdicts]
${CMD} config [--repo <path>]
${CMD} profile        [--repo <path>]
${CMD} profile check  [--repo <path>]
${CMD} profile export [--repo <path>]
${CMD} profile import <file>
${CMD} probe --workspace <ws-id> --agent <preset|uuid> [--model m] [--effort e] [--mode verdict|idle|hang|ask] [--stall-sec n]
`;

/** The repo's Paradev project on this machine, added as a new one if it has none. */
async function resolveProject(repo: string): Promise<string> {
  const want = await realpath(repo);
  for (const { id, path } of await sup.projectsList()) {
    if ((await realpath(path).catch(() => path)) === want) return id;
  }
  // shortcut: a project the account already has on another machine gets a second one here; adopt it instead (`paradev projects setup <id> --local --import <path>`) if that bites.
  const id = await sup.projectsCreate({ name: basename(want), path: want });
  console.log(`Added ${want} to Paradev as project ${basename(want)} (${id}).`);
  return id;
}

/**
 * Each of these asks whether to trust a repo before anything reports "needs input", so an untrusted repo's first
 * stage waits on the prompt unseen. Claude Code and Codex key a worktree's trust to its main checkout, and Codex
 * ignores a trusted parent folder. Antigravity doesn't, so Paradev copies the main checkout's trust to each new
 * worktree.
 */
const TRUST = {
  claude: {
    name: 'Claude Code',
    env: 'PIPELINE_CLAUDE_CONFIG',
    file: process.env.PIPELINE_CLAUDE_CONFIG ?? join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json'),
    trusted: (text: string, repo: string) => JSON.parse(text).projects?.[repo]?.hasTrustDialogAccepted === true,
  },
  codex: {
    name: 'Codex',
    env: 'PIPELINE_CODEX_CONFIG',
    file: process.env.PIPELINE_CODEX_CONFIG ?? join(homedir(), '.codex', 'config.toml'),
    // No TOML parser here: each chunk is one table, running until the next header.
    trusted: (text: string, repo: string) => text.split(/^\[/m).some((t) => t.startsWith(`projects.${JSON.stringify(repo)}]`) && /^trust_level\s*=\s*"trusted"/m.test(t)),
  },
  agy: {
    name: 'Antigravity',
    env: 'PIPELINE_AGY_CONFIG',
    file: process.env.PIPELINE_AGY_CONFIG ?? join(homedir(), '.gemini', 'antigravity-cli', 'settings.json'),
    // shortcut: Paradev before 2.0.12 doesn't copy this trust to worktrees, which this can't see. Check `paradev --version` if old apps linger.
    trusted: (text: string, repo: string) => (JSON.parse(text).trustedWorkspaces ?? []).some((p: string) => {
      try { return realpathSync(p) === repo; } catch { return false; }
    }),
  },
};

/** The program a command line runs. A custom agent's may wrap it: `exec env VAR=… program …`, or `VAR="…" program …`. */
function programOf(command: string, args: string[]) {
  // A quoted value stays one word: the rest of a key with a space in it would pass for the program, and be printed.
  const words = [...(command.match(/("[^"]*"|'[^']*'|\S)+/g) ?? []), ...args];
  // shortcut: an env flag that takes a value (`-u NAME`) is read as the program; parse env's flags if a lineup uses one.
  return words.find((w) => !/^(\w+=|-|(exec|env)$)/.test(w));
}

/** Paradev's own agent wrappers search PATH for the real program, skipping each other by this second line (agent-wrapper v5). */
function installed(program: string) {
  const runnable = (f: string) => {
    try {
      accessSync(f, constants.X_OK);
      return statSync(f).isFile() && !readFileSync(f, 'latin1').slice(0, 512).split('\n')[1]?.startsWith('# Superset agent-wrapper');
    } catch { return false; }
  };
  if (program.includes('/')) return runnable(program);
  // shortcut: this is the PATH superpipe was started with. Paradev's terminals use your login shell's, which is the same unless you start superpipe from elsewhere.
  return (process.env.PATH ?? '').split(delimiter).some((d) => d && runnable(join(d, program)));
}

const CLAUDE_SETTINGS = process.env.PIPELINE_CLAUDE_SETTINGS ?? join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json');

/**
 * Claude Code asks once per person, not per repo, whether to run with its permission prompts off, and like the trust
 * prompt it asks before anything reports "needs input". Accepting writes this key. Managed settings can hold it too,
 * where superpipe may not see it, so the error also says what to do if Claude Code doesn't ask.
 */
async function checkBypassAccepted(repo: string) {
  // Parsed, because Claude Code ignores the whole file, acceptance and all, when it isn't valid JSON.
  if (existsSync(CLAUDE_SETTINGS) && (await readJson(CLAUDE_SETTINGS)).skipDangerousModePermissionPrompt === true) return;
  throw new Error(`You haven't accepted Claude Code's warning about running with its permission prompts off, so its stages would sit on that warning with nothing reporting it. Run \`claude --dangerously-skip-permissions\` in ${repo} once, accept what it asks, then try again. If it asks nothing, add "skipDangerousModePermissionPrompt": true to ${CLAUDE_SETTINGS}, or set PIPELINE_CLAUDE_SETTINGS if your Claude Code settings live elsewhere.`);
}

/**
 * Paradev types an agent's command into a shell. A missing program only prints "command not found" to a shell that
 * stays open, so every attempt stalls. Listing the agents also finds a Paradev that isn't running, before the base moves.
 */
async function checkAgents(repo: string, cfg: Config) {
  if (!installed(sup.BIN)) throw new Error(`\`${sup.BIN}\` isn't on your PATH. The Paradev app installs it in ~/.paradev/bin: add that folder to your PATH, open a new terminal, then try again.`);
  const rows = await sup.agentsList().catch((e: Error) => {
    throw new Error(`Couldn't list Paradev's agents. Is the Paradev app open? ${e.message}`);
  });
  for (const agent of new Set(lineup(cfg).map(({ a }) => a.agent))) {
    const row = rows.find((r) => r.id === agent || r.presetId === agent);
    if (!row) throw new Error(`The lineup uses agent "${agent}", which Paradev doesn't have. \`paradev agents list --local\` lists each one's presetId and id.`);
    const program = programOf(row.command, row.args);
    if (program && !installed(program)) {
      throw new Error(`The lineup uses ${row.label}, whose program \`${program}\` isn't on your PATH, so its stages would stall in a shell that says "command not found". Install it, or fix ${row.label}'s command in Paradev, then try again.`);
    }
    const bypasses = / --(dangerously-skip-permissions|permission-mode[ =]bypassPermissions)\b/.test([row.command, ...row.args].join(' '));
    if (program && basename(program) === 'claude' && bypasses) await checkBypassAccepted(repo);
  }
}

/** Ship opens the PR with gh and the steward reads it with gh, both hours after start. `repo view` proves gh is installed, logged in and can see the repo. */
async function checkGh(repo: string, cfg: Config) {
  if (!cfg.stages.some((s) => (s.pr && cfg.ship.push !== false) || s.watch === 'pr')) return;
  const r = await gh(repo, ['repo', 'view', '--json', 'url'], 30);
  if (r.code) throw new Error(`The template opens a PR with gh, and \`gh repo view\` failed in ${repo}: ${r.output.trim().split('\n').slice(0, 2).join(' ')}. Install gh and run \`gh auth login\` as an account that can see this repo, then try again.`);
}

async function checkAgentTrust(repo: string, cfg: Config) {
  const real = await realpath(repo);
  for (const [agent, t] of Object.entries(TRUST)) {
    if (!lineup(cfg).some(({ a }) => a.agent === agent)) continue;
    if (existsSync(t.file) && t.trusted(await readFile(t.file, 'utf8'), real)) continue;
    throw new Error(`${t.name} hasn't trusted ${real}, going by ${t.file}, so its first stage would sit on a trust prompt with nothing reporting it. Run \`${agent}\` in ${real} once, accept the prompt, then try again. If your ${t.name} config lives elsewhere, set ${t.env}.`);
  }
}

type Listed = { slug: string; efforts: string[]; shown: boolean };

/**
 * Agents that list their own models and each model's efforts. Models come and go monthly, and Paradev only finds a bad
 * one at launch, where it fails every attempt at the stage. So a lineup's are checked here, before a workspace exists.
 * A listing that fails only warns, unless `refuse` says why that agent couldn't run a stage either.
 */
const MODELS: Record<string, { cmd: string[]; timeoutMs: number; parse: (out: string) => Listed[]; refuse?: string }> = {
  codex: {
    cmd: ['codex', 'debug', 'models'],
    timeoutMs: 60_000,
    parse: (out) => JSON.parse(out).models.map((m: any) => ({
      slug: m.slug,
      efforts: (m.supported_reasoning_levels ?? []).map((l: any) => l.effort),
      shown: (m.visibility ?? 'list') === 'list',
    })),
  },
  agy: {
    cmd: ['agy', 'models'],
    timeoutMs: 20_000,
    // A `<id>\t<name>` line per model and effort, the effort a suffix on the id. A launch takes the bare id and --effort.
    parse: (out) => {
      const efforts = new Map<string, string[]>();
      // Zero-width spaces stripped and nameless lines skipped, as Paradev's own parser does (cli-listings.ts).
      for (const line of stripVTControlCharacters(out).replaceAll(String.fromCodePoint(0x200b), '').split('\n')) {
        const [id, name] = line.split('\t').map((part) => part.trim());
        if (!id || !name) continue;
        const [, slug, effort] = id.match(/^(.+?)(?:-(none|minimal|low|medium|high|xhigh|max))?$/s)!;
        efforts.set(slug, [...(efforts.get(slug) ?? []), ...(effort ? [effort] : [])]);
      }
      return [...efforts].map(([slug, e]) => ({ slug, efforts: e, shown: true }));
    },
    refuse: 'A logged-out agy can\'t list its models, or run a stage. Run `agy login`, then try again.',
  },
};

async function checkModels(cfg: Config) {
  for (const [agent, { cmd, timeoutMs, parse, refuse }] of Object.entries(MODELS)) {
    const mine = lineup(cfg).filter(({ a }) => a.agent === agent && (a.model || a.effort));
    if (!mine.length) continue;
    let listed: Listed[];
    try {
      listed = parse((await promisify(execFile)(cmd[0], cmd.slice(1), { timeout: timeoutMs, maxBuffer: 64 << 20 })).stdout);
      // No efforts on any model means the listing's format has changed, not that every model lost its efforts.
      if (!listed.some((m) => m.efforts.length)) throw new Error('it listed no models with efforts');
    } catch (e) {
      const why = (e as { killed?: boolean }).killed ? `no answer in ${timeoutMs / 1000}s` : (e as Error).message.split('\n').slice(0, 2).join(' ');
      if (refuse) throw new Error(`\`${cmd.join(' ')}\` failed: ${why}. ${refuse}`);
      // A changed agent shouldn't block a run the check can't judge.
      console.warn(`Warning: \`${cmd.join(' ')}\` failed, so the lineup's ${agent} models and efforts aren't checked: ${why}`);
      continue;
    }
    for (const { s, role, a } of mine) {
      const model = a.model ? listed.find((m) => m.slug === a.model) : undefined;
      if (a.model && !model) {
        throw new Error(`${s.id}'s ${role} asks ${agent} for model "${a.model}", which \`${cmd.join(' ')}\` doesn't list. It lists: ${listed.filter((m) => m.shown).map((m) => m.slug).join(', ')}.`);
      }
      // With no model, the agent picks its default, so the effort has only to be one some model takes.
      const efforts = model ? model.efforts : [...new Set(listed.flatMap((m) => m.efforts))];
      if (a.effort && !efforts.includes(a.effort)) {
        throw new Error(`${s.id}'s ${role} asks ${labelOf(a)} for effort "${a.effort}", which it doesn't take. It takes: ${efforts.join(', ') || 'none'}.`);
      }
    }
  }
}

/** A reviewer on the model of the author it reviews shares that author's blind spots. A warning, since a single-model lineup is the operator's call. */
function warnSameModel(cfg: Config) {
  const key = (a: AgentSpec) => `${a.agent}:${a.model ?? ''}`;
  for (const [i, s] of cfg.stages.entries()) {
    // A review-only stage reviews the work of the last author before it.
    const author = s.author ?? cfg.stages.slice(0, i).findLast((x) => x.author)?.author;
    if (!author) continue;
    for (const r of s.reviewers ?? []) {
      if (key(r) === key(author)) console.warn(`Warning: ${s.id}'s reviewer ${labelOf(r)} runs the same model as the author it reviews.`);
    }
  }
}

/** Returns the ref the run will fork from once the base is current: origin's, if there is one. */
async function fetchBase(repo: string, base: string): Promise<string> {
  const remote = `origin/${base}`;
  await g.git(repo, ['fetch', '--quiet', 'origin', base]).catch((e: Error) => console.warn(`Couldn't fetch ${remote}, so ${base} is checked against the last fetch: ${e.message}`));
  return g.git(repo, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}`]).then(() => remote, () => base);
}

/** Each of these would otherwise surface only once a workspace exists and the spec author is running. */
async function openspecPreflight(repo: string, slug: string, base: string) {
  // OpenSpec's change-name grammar (change-utils.js), stricter than the driver's.
  if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(slug)) throw new Error('--slug must be an OpenSpec change name: a letter first, then lowercase letters and digits in dash-separated words');
  const has = async (path: string) => (await g.git(repo, ['ls-tree', '--name-only', base, path])).trim() !== '';
  if (await has(`openspec/specs/${slug}`)) throw new Error(`${base} already has openspec/specs/${slug}. Pick another slug.`);
  // A proposal merged ahead of its code is the spec stage's first draft.
  if (await has(`openspec/changes/${slug}`)) console.log(`${base} already has openspec/changes/${slug}, so the spec stage starts from it.`);
  const v = await g.sh('openspec --version', repo);
  if (v.code !== 0) throw new Error(`The openspec preset needs the openspec CLI on PATH: ${v.output.trim()}`);
}

/**
 * The PR merges into origin's base branch, so the run must start from exactly that, whichever ref Paradev forks from.
 * A base that's only behind is fast-forwarded. One with commits of its own would carry them into the PR, so it's refused.
 */
async function bringBaseCurrent(repo: string, base: string) {
  const remote = `origin/${base}`;
  const sha = (ref: string) => g.git(repo, ['rev-parse', '--verify', '--quiet', ref]).then((s) => s.trim(), () => undefined);
  const mine = await sha(`refs/heads/${base}`);
  const theirs = await sha(`refs/remotes/${remote}`);
  if (!mine || !theirs || mine === theirs) return;
  const [ahead, behind] = (await g.git(repo, ['rev-list', '--left-right', '--count', `${mine}...${theirs}`])).trim().split(/\s+/).map(Number);
  const worktrees = (await g.git(repo, ['worktree', 'list', '--porcelain'])).split('\n\n');
  const where = worktrees.find((w) => w.split('\n').includes(`branch refs/heads/${base}`))?.match(/^worktree (.+)$/m)?.[1];
  if (ahead) {
    const [state, fix] = behind
      ? [`has diverged from ${remote} (${ahead} ahead, ${behind} behind)`, `Rebase it onto ${remote}${where ? ` in ${where}` : ''}`]
      : [`has ${ahead} commit(s) that aren't on ${remote}, which would ride into the PR`, `Push them, or move them off ${base}`];
    throw new Error(`${base} ${state}. A run must start from exactly the code its PR merges into. ${fix}, then start again.`);
  }
  // A checked-out base moves with its worktree. Otherwise only the ref moves, and only from where it was.
  if (where) {
    await g.git(where, ['merge', '--ff-only', '--quiet', theirs]).catch((e: Error) => {
      throw new Error(`${base} is ${behind} commit(s) behind ${remote}, and fast-forwarding it in ${where} failed: ${e.message}`);
    });
  } else {
    await g.git(repo, ['update-ref', `refs/heads/${base}`, theirs, mine]);
  }
  console.log(`Fast-forwarded ${base} to ${remote} (${behind} commit(s)).`);
}

async function start(o: { slug?: string; brief?: string; repo?: string; branch?: string }) {
  if (!o.slug || !o.brief) throw new Error(USAGE);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(o.slug)) throw new Error('--slug must be lowercase letters, digits and dashes');
  // The agents key their trust to it, and Paradev its project.
  const repo = await g.mainCheckout(resolve(o.repo ?? '.'));
  const cfg = await resolveConfig(repo);
  checkPrompts(cfg);
  warnSameModel(cfg);
  const brief = await readFile(o.brief, 'utf8').catch((e: Error) => { throw new Error(`Couldn't read the --brief file: ${e.message}`); });
  const baseBranch = cfg.ship.baseBranch ?? (await g.defaultBranch(repo));
  const branch = o.branch ?? o.slug;
  await g.git(repo, ['check-ref-format', '--branch', branch]).catch(() => { throw new Error(`--branch ${branch} isn't a valid git branch name`); });
  if (/^#?\d+$/.test(branch)) throw new Error(`gh would take a branch called ${branch} for pull request ${branch.replace('#', '')}, so the run could watch the wrong PR. Name another with --branch, such as feat/${branch.replace('#', '')}.`);
  if (branch === baseBranch) throw new Error(`${branch} is the branch the PR merges into, so the run's work would go straight to it with no PR. Name another with --branch, such as feat/${o.slug === branch ? 'my-change' : o.slug}.`);
  // Paradev would check either out as it is, so the run would start from commits its reviewers are never shown.
  const taken = async (ref: string) => g.git(repo, ['rev-parse', '--verify', '--quiet', ref]).then(() => true, () => false);
  const exists = (name: string, startOver: string) => new Error(`The branch ${name} already exists, and the run would build on its commits and put them in its PR. Resume its run, or start on another --branch. ${startOver}`);
  if (await taken(`refs/heads/${branch}`)) {
    throw exists(branch, `To start over on this one, delete its workspace if it has one, then the branch: \`paradev workspaces list --local --search ${branch}\` gives the workspace's id (with --archived too, if you archived it), \`paradev workspaces delete <id> --local\` loses its uncommitted changes for good, and \`git -C ${repo} branch -D ${branch}\` its commits.`);
  }
  // Asked too, as this clone may never have fetched it, and then ship's push would be refused, hours from now.
  // Git can't keep a branch beside one whose name is a folder of it, either way round.
  const above = branch.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'));
  const onOrigin = await g.git(repo, ['ls-remote', 'origin', ...[branch, `${branch}/*`, ...above].map((b) => `refs/heads/${b}`)])
    .then((s) => s.split('\n').filter(Boolean).map((l) => l.split('\t')[1].replace('refs/heads/', '')), (): string[] => []);
  if ((await taken(`refs/remotes/origin/${branch}`)) || onOrigin.includes(branch)) {
    throw exists(`origin/${branch}`, `If an earlier run left it, delete it on origin if it's still there. If this clone still lists it, \`git -C ${repo} branch -dr origin/${branch}\` clears that.`);
  }
  if (onOrigin.length) throw new Error(`The branch ${branch} couldn't be pushed: origin has ${onOrigin[0]}, and git can't keep both names. Start on another --branch.`);
  await checkAgents(repo, cfg);
  await checkGh(repo, cfg);
  await checkAgentTrust(repo, cfg);
  await checkModels(cfg);
  const forkFrom = await fetchBase(repo, baseBranch);
  if (cfg.preset === 'openspec') await openspecPreflight(repo, o.slug, forkFrom);
  // Last, as they change things: only a start that passed every check moves the base or adds a Paradev project.
  await bringBaseCurrent(repo, baseBranch);
  const projectId = await resolveProject(repo);

  const ws = await sup.workspaceCreate({ projectId, name: o.slug, branch, baseBranch });
  if (ws.alreadyExists) throw new Error(`A workspace for ${branch} already exists. Resume its run, or start on another --branch. To start over on this one, delete the workspace with \`paradev workspaces delete ${ws.id} --local\`, which loses its uncommitted changes for good, then its branch with \`git -C ${repo} branch -D ${branch}\`. Archiving isn't enough: start would bring the workspace back.`);
  const dir = await sup.workspaceField(ws.id, 'worktreePath');
  const baseSha = await g.head(dir);
  const first = cfg.stages[0].id;
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const st: RunState = {
    version: 2, id: `${o.slug}-${stamp}`, slug: o.slug, repo, dir, workspaceId: ws.id,
    branch: await sup.workspaceField(ws.id, 'branch').catch(() => branch),
    baseBranch, baseSha, brief, driverCommit: await driverCommit(), setupDone: false,
    current: first, status: 'running', attempts: 0, reviewRounds: 0, transitions: 0,
    stageStart: { [first]: baseSha }, feedback: [], notes: [], history: [], activeTerminals: [],
  };
  // Saved before anything that can fail, so the new workspace always has a run to resume.
  await save(st);
  await claimRun(st.id);
  console.log(`Run ${st.id}\nProfile ${cfg.profile}\nWorkspace ${ws.id}\nWorktree ${dir}\n`);
  await setUp(st, cfg);
  await drive(st, cfg);
}

async function resume(id: string, o: { approve?: boolean; note?: string; goto?: string }) {
  const st = await load(id);
  if (st.status === 'done') throw new Error('That run is already done.');
  await claimRun(id);
  // No stage runs before setup succeeds, so a config fixed after a failed setup still applies.
  const cfg = st.setupDone ? await frozenConfig(id) : await resolveConfig(st.repo);
  // A run can wait days for a human, long enough for an agent's program or gh's login to go.
  await checkAgents(st.repo, cfg);
  await checkGh(st.repo, cfg);
  const now = await driverCommit();
  if (!st.setupDone) {
    checkPrompts(cfg);
    // The lineup may not be the one start checked.
    warnSameModel(cfg);
    await checkAgentTrust(st.repo, cfg);
    await checkModels(cfg);
    st.driverCommit = now;
    // No stage has run, and the re-resolved template may start with a different one.
    st.current = cfg.stages[0].id;
    st.stageStart = { [st.current]: await g.head(st.dir) };
  } else if (st.driverCommit && now && now !== st.driverCommit) {
    console.warn(`Warning: ${CMD} has moved from ${st.driverCommit.slice(0, 8)} to ${now.slice(0, 8)} since this run started. Its prompts and config are frozen, but the driver running it is the new one.`);
  }
  await resumeRun(st, cfg, o);
  if (!st.setupDone) await setUp(st, cfg);
  await drive(st, cfg);
}

async function steer(id: string, o: { to?: string; note?: string; approve?: boolean }) {
  if (!o.to) throw new Error(USAGE);
  const st = await load(id);
  // Checked before the driver is stopped: a steer that resume would refuse should leave the run going.
  const cfg = st.setupDone ? await frozenConfig(id) : await resolveConfig(st.repo);
  checkTarget(st, cfg, '--to', o.to, o.approve);
  await checkAgents(st.repo, cfg);
  await checkGh(st.repo, cfg);
  const pid = await liveDriver(id);
  if (pid) {
    // As Ctrl-C would: its handler exits and takes the pid file, and the resume settles whatever it was doing.
    try { process.kill(pid, 'SIGINT'); } catch { /* it has already exited */ }
    for (const until = Date.now() + 30_000; await liveDriver(id); await new Promise((r) => setTimeout(r, 200))) {
      if (Date.now() > until) throw new Error(`The driver (pid ${pid}) didn't stop within 30s. Stop it yourself, then run \`${CMD} resume ${id} --goto ${o.to}${o.approve ? ' --approve' : ''}\`.`);
    }
    console.log(`Stopped the driver (pid ${pid}).`);
  }
  await resume(id, { goto: o.to, note: o.note, approve: o.approve });
}

async function status(id: string) {
  const st = await load(id);
  const pid = st.status === 'running' ? await liveDriver(id) : undefined;
  const driver = st.status !== 'running' ? '' : pid ? `, driven by pid ${pid}` : `, but no driver is running it: resume with \`${CMD} resume ${id}\``;
  console.log(`${st.id}: ${st.status} at ${st.current}${driver} (attempt ${st.attempts + 1}, ${st.transitions} stage runs since the run started or was last resumed)`);
  console.log(`worktree ${st.dir}  branch ${st.branch}\nworkspace ${st.workspaceId}`);
  const cfg = st.setupDone ? await frozenConfig(id) : await resolveConfig(st.repo);
  const ids = cfg.stages.map((s) => s.id);
  const at = ids.indexOf(st.current);
  const advanced = new Set(st.history.filter((h) => h.event === 'advance').map((h) => h.stage));
  const now = st.status === 'done' ? '✓' : st.status === 'paused' ? '⏸' : '▶';
  console.log('\nStages (✓ done, ▶ running, ⏸ paused, · to come, – skipped):');
  for (const [i, s] of ids.entries()) console.log(`  ${i === at ? now : i > at ? '·' : advanced.has(s) ? '✓' : '–'} ${s}`);
  if (st.pause) console.log(`\nPaused (${st.pause.kind}): ${st.pause.message}`);
  console.log('\nHistory:');
  for (const h of st.history.slice(-20)) console.log(`  ${h.ts.slice(5, 16)} ${h.stage.padEnd(12)} ${h.event.padEnd(8)} ${h.detail.replace(/\s+/g, ' ').slice(0, 140)}`);
}

async function showLog(id: string, o: { verdicts?: boolean }) {
  checkRunExists(id);
  for (const line of (await readFile(join(runDir(id), 'log.jsonl'), 'utf8')).split('\n').filter(Boolean)) {
    let e: { ts: string; stage: string; msg: string; verdict?: Verdict };
    // A crash mid-append can leave a cut line: show it raw rather than lose the whole log to it.
    try { e = JSON.parse(line); } catch { console.log(line); continue; }
    if (o.verdicts && !e.verdict) continue;
    console.log(`${e.ts.slice(5, 19)} ${e.stage.padEnd(12)} ${e.msg}`);
    if (e.verdict?.reason) console.log(`  reason: ${e.verdict.reason}`);
    if (e.verdict?.summary && e.verdict.summary !== e.verdict.reason) console.log(`  summary: ${e.verdict.summary}`);
  }
}

/** Run one agent through the driver's real supervision code, outside any pipeline run. */
async function probe(o: { workspace?: string; agent?: string; model?: string; effort?: string; mode?: string; 'stall-sec'?: string }) {
  if (!o.workspace || !o.agent) throw new Error(USAGE);
  const mode = o.mode ?? 'verdict';
  const dir = await sup.workspaceField(o.workspace, 'worktreePath');
  await mkdir(join(dir, '.pipeline/run'), { recursive: true });
  await writeFile(join(dir, '.pipeline/.gitignore'), '*\n');
  const rel = '.pipeline/run/verdict-probe.json';
  await rm(join(dir, rel), { force: true });
  const json = JSON.stringify({ verdict: 'advance', summary: 'probe', reason: 'probe' });
  const write = `write exactly this JSON on one line to the file ${rel}, then stop: ${json}`;
  const prompt = mode === 'idle'
    ? 'Reply with the single word hello. Do not create or modify any files.'
    : mode === 'hang'
      // opencode kills a shell command after 120s by default, so the stall must fire first:
      // run with PIPELINE_POLL_MS=1000 and --stall-sec 20 or less.
      ? `Run exactly this shell command and wait for it to finish: sleep 900. Then ${write}`
      : mode === 'ask'
        ? `Ask me what my favourite colour is, then end your turn and wait for my reply. Once I've replied, ${write}`
        : `Do nothing except this: ${write}`;

  console.log(`Probing ${o.agent}${o.model ? `:${o.model}` : ''} (mode: ${mode})`);
  const t0 = Date.now();
  const { sessionId } = await sup.agentsCreate({ agent: o.agent, model: o.model, effort: o.effort, workspaceId: o.workspace, prompt });
  console.log(`terminal ${sessionId}`);
  try {
    const r = await supervise({
      workspaceId: o.workspace, terminalId: sessionId, label: o.agent, targets: [],
      verdictAbs: join(dir, rel), timeoutSec: 600, humanWaitSec: 600,
      stallSec: Number(o['stall-sec'] ?? 60), fatalPhrases: [], interactive: mode === 'ask',
      nudgeText: `Now ${write}`,
      invalidText: (e) => `That file is invalid (${e}). Now ${write}`,
      log: async (m) => console.log(`  ${((Date.now() - t0) / 1000).toFixed(0)}s ${m}`),
      onBlocked: async () => console.log('  agent is waiting for input'),
    });
    const secs = ((Date.now() - t0) / 1000).toFixed(0);
    console.log(r.kind === 'verdict' ? `\nPASS after ${secs}s: got a valid verdict` : `\nFAIL after ${secs}s${r.fatal ? ' (fatal)' : ''}: ${r.reason}`);
  } finally {
    await sup.terminalsClose(o.workspace, sessionId).catch(() => undefined);
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      slug: { type: 'string' }, brief: { type: 'string' }, repo: { type: 'string' }, branch: { type: 'string' },
      approve: { type: 'boolean' }, note: { type: 'string' }, goto: { type: 'string' }, to: { type: 'string' }, verdicts: { type: 'boolean' },
      workspace: { type: 'string' }, agent: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' },
      mode: { type: 'string' }, 'stall-sec': { type: 'string' },
    },
  });
  const [cmd, id] = positionals;
  // Bare, in a terminal: the inbox. Bare with flags is a mistake, not the inbox: refuse as before, rather than drop them silently. Bare, otherwise: the usage, as before — pipes and scripts never wanted a TUI.
  if (!cmd && process.stdin.isTTY && process.stdout.isTTY && !Object.values(values).some((v) => v !== undefined)) return inbox();
  if (cmd === 'help') return console.log(USAGE);
  // Ignored, either would leave `resume --approve` to approve a run the human meant to send elsewhere.
  if (cmd === 'resume' && values.to !== undefined) throw new Error('resume takes --goto <stage>, not --to.');
  if (cmd === 'steer' && values.goto !== undefined) throw new Error('steer takes --to <stage>, not --goto.');
  if (cmd === 'start') return start(values);
  if (cmd === 'resume' && id) return resume(id, values);
  if (cmd === 'steer' && id) return steer(id, values);
  if (cmd === 'status' && id) return status(id);
  if (cmd === 'log' && id) return showLog(id, values);
  if (cmd === 'config') return console.log(JSON.stringify(await resolveConfig(resolve(values.repo ?? '.')), null, 2));
  if (cmd === 'profile' && !id) return buildProfile(resolve(values.repo ?? '.'));
  if (cmd === 'profile' && id === 'check') return checkProfile(resolve(values.repo ?? '.'));
  if (cmd === 'profile' && id === 'export') return exportProfile(resolve(values.repo ?? '.'));
  if (cmd === 'profile' && id === 'import' && positionals[2]) return importProfile(positionals[2]);
  if (cmd === 'probe') return probe(values);
  console.log(USAGE);
  process.exit(1);
}

// Left to its default, a signal skips the exit handlers, which free the run and stop its commands.
for (const [signal, n] of [['SIGHUP', 1], ['SIGINT', 2], ['SIGTERM', 15]] as const) process.on(signal, () => process.exit(128 + n));

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
