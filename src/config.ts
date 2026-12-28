/**
 * Where a run's config comes from. Its stages come from a template, which the operator's config names. Every other
 * key is merged layer over layer: superpipe's `defaults.json`, the operator's own `config.json`, the spec preset,
 * then the repo's profile, found by the repo's `origin` remote. Each layer's `stages.<id>` merges into the template's
 * stage of that id. The resolved config is frozen into the run directory at start, so no later edit to any layer,
 * the template included, changes a run already under way.
 */
import { existsSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as g from './git.ts';
import type { Config } from './types.ts';

export const CMD = 'superpipe';
export const SUPERPIPE_HOME = process.env.PIPELINE_HOME ?? join(homedir(), '.superpipe');
export const PERSONAL_REPOS = join(SUPERPIPE_HOME, 'repos');
export const runDir = (id: string) => join(SUPERPIPE_HOME, 'runs', id);
export const ROOT = join(import.meta.dirname, '..');
const DEFAULTS_FILE = join(ROOT, 'defaults.json');
const OPERATOR_FILE = join(SUPERPIPE_HOME, 'config.json');
const TEMPLATE_DIRS = [join(SUPERPIPE_HOME, 'templates'), join(ROOT, 'templates')];

export type Json = Record<string, unknown>;

/** Names the file on a parse error: profile lookup parses every profile, so one bad file breaks it for every repo. */
export async function readJson(file: string): Promise<Json> {
  const text = await readFile(file, 'utf8');
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`${file} isn't valid JSON: ${(e as Error).message}`);
  }
}
export const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** An `author` is replaced whole: an operator's codex author must not inherit the template's Claude model. */
export function merge(base: Json, over: Json): Json {
  const out: Json = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = k !== 'author' && isObject(v) && isObject(out[k]) ? merge(out[k] as Json, v) : v;
  return out;
}

/** `git@host:org/repo.git`, `ssh://git@host/org/repo` and `https://host/org/repo` all key as `host/org/repo`. A local path keys as itself. */
export function remoteKey(url: string): string {
  const u = url.trim().replace(/\/+$/, '').replace(/\.git$/, '');
  const scheme = u.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?(.+)$/i);
  const scp = scheme ? null : u.match(/^(?:[^@/]+@)?([^/:]+):(.+)$/);
  return (scheme ? scheme[1] : scp ? `${scp[1]}/${scp[2]}` : u).toLowerCase();
}

async function firstMatch(want: string): Promise<{ file: string; profile: Json } | undefined> {
  const files = existsSync(PERSONAL_REPOS) ? (await readdir(PERSONAL_REPOS)).filter((f) => f.endsWith('.json')).sort() : [];
  for (const f of files) {
    const profile = await readJson(join(PERSONAL_REPOS, f));
    if (typeof profile.remote === 'string' && remoteKey(profile.remote) === want) return { file: join(PERSONAL_REPOS, f), profile };
  }
}

export const originOf = (repo: string) => g.git(repo, ['remote', 'get-url', 'origin']).then((s) => s.trim(), (e: Error) => {
  throw new Error(`A profile is matched by the repo's origin remote, and ${repo} has none: ${e.message}`);
});

export async function findProfile(repo: string): Promise<{ file: string; profile: Json }> {
  const want = remoteKey(await originOf(repo));
  const hit = await firstMatch(want);
  if (!hit) throw new Error(`No profile in ${PERSONAL_REPOS} whose "remote" is ${want}, the origin of ${repo}. To make one, run \`${CMD} profile --repo ${repo}\`.`);
  return hit;
}

/**
 * Where a built or imported profile is saved: over the profile that already matches, since a second one could sort
 * first and silently outrank it. Otherwise a file named for the whole remote, so no two remotes share one.
 */
export async function profileTarget(remote: string): Promise<string> {
  return (await firstMatch(remoteKey(remote)))?.file ?? join(PERSONAL_REPOS, `${remoteSlug(remote)}.json`);
}

/** A file name for the whole remote: `git@github.com:Org/Repo.git` → `github-com-org-repo`. */
export const remoteSlug = (remote: string) => remoteKey(remote).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

const SHARED_KEYS = ['commands', 'paths', 'stages', 'ship', 'setup', 'setupReadyFile', 'setupTimeoutSec', 'instructions', 'fatalPhrases', 'testsMustFailBeforeImplement'];
const OPERATOR_KEYS = ['template', 'limits', 'profileAgent', ...SHARED_KEYS];
const PROFILE_KEYS = ['remote', 'preset', ...SHARED_KEYS];
/** Not `paths`: a template of the operator's may use path names of its own. */
const NESTED_KEYS = {
  commands: ['test', 'checks'],
  limits: ['maxAttemptsPerStage', 'maxReviewRounds', 'maxTransitions', 'humanWaitSec', 'defaultTimeoutSec', 'stallSec', 'watchSec', 'watchDays'],
  ship: ['push', 'draftPr', 'prBody', 'baseBranch'],
};

const unknownKeys = (where: string, o: Json, allowed: string[]) => {
  const bad = Object.keys(o).filter((k) => !allowed.includes(k));
  if (bad.length) throw new Error(`${where} has unknown key(s) ${bad.join(', ')}. It may set ${allowed.join(', ')}.`);
};

/** A misspelt key would otherwise do nothing, and the default would apply unseen. */
function checkKeys(file: string, layer: Json, allowed: string[]) {
  unknownKeys(file, layer, allowed);
  for (const [k, keys] of Object.entries(NESTED_KEYS)) {
    if (layer[k] === undefined) continue;
    if (!isObject(layer[k])) throw new Error(`${file}: "${k}" must be an object, and it's ${JSON.stringify(layer[k])}.`);
    unknownKeys(`${file}'s ${k}`, layer[k], keys);
  }
}

export async function operatorConfig(): Promise<Json> {
  const operator = existsSync(OPERATOR_FILE) ? await readJson(OPERATOR_FILE) : {};
  checkKeys(OPERATOR_FILE, operator, OPERATOR_KEYS);
  return operator;
}

const PROFILE_STAGE_KEYS = ['checks', 'extraWritable', 'extraForbidden', 'forbiddenExcept'];
const STAGE_KEYS = ['id', 'human', 'author', 'interactive', 'reviewers', 'timeoutSec', 'writes', 'forbids', 'gate', 'commitType', 'approveRevert', 'pr', 'watch', ...PROFILE_STAGE_KEYS];
const STAGE_ID = /^[a-z0-9][a-z0-9-]*$/;

export function checkProfileKeys(file: string, profile: Json) {
  const owned = ['template', 'limits', 'profileAgent'].filter((k) => k in profile);
  for (const [id, sc] of Object.entries(isObject(profile.stages) ? profile.stages : {})) {
    if (isObject(sc)) owned.push(...Object.keys(sc).filter((k) => !PROFILE_STAGE_KEYS.includes(k)).map((k) => `stages.${id}.${k}`));
  }
  if (owned.length) throw new Error(`${file} sets ${owned.join(', ')}. A profile holds facts about the repo. The template, lineup, limits and timeouts are each operator's own, in ${OPERATOR_FILE}.`);
  checkKeys(file, profile, PROFILE_KEYS);
}

async function loadTemplate(name: string): Promise<Json[]> {
  const file = STAGE_ID.test(name) ? TEMPLATE_DIRS.map((d) => join(d, `${name}.json`)).find((f) => existsSync(f)) : undefined;
  if (!file) throw new Error(`No template named "${name}" in ${TEMPLATE_DIRS.join(' or ')}.`);
  const stages = (await readJson(file)).stages;
  if (!Array.isArray(stages) || !stages.length || !stages.every(isObject)) throw new Error(`${file} needs "stages": a list of stage objects.`);
  for (const s of stages) {
    if (typeof s.id !== 'string' || !STAGE_ID.test(s.id)) throw new Error(`${file}: every stage needs an "id" of lowercase letters, digits and dashes, and ${JSON.stringify(s.id)} isn't one.`);
    if (stages.find((x) => x.id === s.id) !== s) throw new Error(`${file} has two stages called ${s.id}.`);
    unknownKeys(`${file}'s stage ${s.id}`, s, STAGE_KEYS);
  }
  return stages;
}

function overlay(stages: Json[], over: unknown = {}, source: string): Json[] {
  if (!isObject(over) || !Object.values(over).every(isObject)) throw new Error(`${source}: "stages" must map stage ids to objects.`);
  const out = [...stages];
  for (const [id, sc] of Object.entries(over) as [string, Json][]) {
    const i = out.findIndex((s) => s.id === id);
    if (i < 0) throw new Error(`${source} sets stages.${id}, and the template has no stage "${id}". Its stages: ${out.map((s) => s.id).join(', ')}.`);
    unknownKeys(`${source}'s stages.${id}`, sc, STAGE_KEYS.filter((k) => k !== 'id'));
    out[i] = merge(out[i], sc);
  }
  return out;
}

/** What only makes sense once every layer has had its say: an operator may give a stage its agents. */
function checkStages(stages: Json[]) {
  for (const s of stages) {
    if (s.reviewers !== undefined && !Array.isArray(s.reviewers)) throw new Error(`stages.${s.id}.reviewers must be a list of agents, and it's ${JSON.stringify(s.reviewers)}.`);
    const agents = Boolean(s.author) || (s.reviewers ?? []).length > 0;
    if (s.human && agents) throw new Error(`Stage ${s.id} is a human stage, so it can't have an author or reviewers.`);
    if (!s.human && !agents) throw new Error(`Stage ${s.id} has no author or reviewers. Give it one, or make it "human": true.`);
    if (s.interactive && !s.author) throw new Error(`Stage ${s.id} is interactive, so it needs an author to talk with you.`);
    if (s.watch !== undefined && s.watch !== 'pr') throw new Error(`Stage ${s.id} has watch ${JSON.stringify(s.watch)}; use "pr".`);
    if (s.watch && !s.author) throw new Error(`Stage ${s.id} watches the PR, so it needs an author to act on what it sees.`);
    if (s.watch && s !== stages.at(-1)) throw new Error(`Stage ${s.id} watches the PR until it merges, so it must be the last stage.`);
    if (s.gate !== undefined && s.gate !== 'red' && s.gate !== 'green') throw new Error(`Stage ${s.id} has gate ${JSON.stringify(s.gate)}; use red or green.`);
  }
}

const SPEC_CHANGE = 'openspec/changes/{slug}';

/** Spec formats. A markdown profile names its own spec paths. */
const PRESETS: Record<NonNullable<Config['preset']>, Json> = {
  markdown: {},
  openspec: {
    paths: { spec: [`${SPEC_CHANGE}/**`], specDoc: `${SPEC_CHANGE}/` },
    stages: {
      // `validate` never reads proposal.md, and `--type change` stops it checking that one exists.
      spec: { extraForbidden: [`${SPEC_CHANGE}/tasks.md`], checks: [`test -s ${SPEC_CHANGE}/proposal.md`, 'openspec validate {slug} --type change --strict'] },
      // Living specs are synced when a change is archived, after it merges, so implement may only write its own tasks.
      implement: { extraForbidden: ['openspec/**'], forbiddenExcept: [`${SPEC_CHANGE}/tasks.md`], checks: [`test -s ${SPEC_CHANGE}/tasks.md`] },
    },
  },
};

const REQUIRED = ['commands.test', 'paths.spec', 'paths.specDoc', 'paths.tests'];

export async function resolveConfig(repo: string): Promise<Config> {
  const operator = await operatorConfig();
  const { file, profile } = await findProfile(repo);
  checkProfileKeys(file, profile);
  const { remote: _remote, ...facts } = profile;
  const preset = (facts.preset ?? 'markdown') as string;
  if (!Object.hasOwn(PRESETS, preset)) throw new Error(`${file} has preset "${preset}"; use ${Object.keys(PRESETS).join(' or ')}.`);
  const presetLayer = PRESETS[preset as keyof typeof PRESETS];

  const top = [await readJson(DEFAULTS_FILE), operator, presetLayer, { ...facts, preset, profile: file }].reduce(merge, {});
  let stages = await loadTemplate(String(top.template));
  stages = overlay(stages, operator.stages, OPERATOR_FILE);
  // shortcut: presets are keyed by stage id, so a template that renames spec or implement loses their checks. Key them by role if one does.
  const presetStages = Object.entries((presetLayer.stages ?? {}) as Json).filter(([id]) => stages.some((s) => s.id === id));
  stages = overlay(stages, Object.fromEntries(presetStages), `the ${preset} preset`);
  stages = overlay(stages, facts.stages, file);
  checkStages(stages);
  // With nothing pushed there's no PR to watch, so the run ends at the stage before.
  if ((top.ship as Json).push === false) stages = stages.filter((s) => !s.watch);

  const cfg = { ...top, stages };
  const missing = REQUIRED.filter((path) => path.split('.').reduce<unknown>((o, k) => (isObject(o) ? o[k] : undefined), cfg) === undefined);
  if (missing.length) throw new Error(`${file} is missing ${missing.join(', ')} (and neither ${DEFAULTS_FILE} nor ${OPERATOR_FILE} supplies them).`);
  // A lone string would be spread into its characters, each a path or a command. An empty fatal phrase would match every
  // screen, so every failed turn would pause the run as an account problem.
  const lists = [
    ['fatalPhrases', top.fatalPhrases],
    ['commands.checks', (top.commands as Json).checks],
    ...stages.flatMap((s) => ['writes', 'forbids', 'extraWritable', 'extraForbidden', 'forbiddenExcept', 'checks'].map((k) => [`stages.${s.id}.${k}`, s[k]])),
  ] as [string, unknown][];
  for (const [name, v] of lists) {
    if (v !== undefined && !(Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim()))) throw new Error(`${name} must be a list of non-empty strings, and it's ${JSON.stringify(v)}.`);
  }
  // A misspelt path would otherwise stand for no globs, silently emptying a stage's paths.
  const known = new Set([...Object.keys(top.paths as Json), 'changelog']);
  for (const s of stages) {
    for (const glob of [...((s.writes ?? []) as string[]), ...((s.forbids ?? []) as string[])]) {
      const name = String(glob).match(/^\{paths\.(\w+)\}$/)?.[1];
      if (name && !known.has(name)) throw new Error(`Stage ${s.id} uses {paths.${name}}, and the paths a stage can use are ${[...known].join(', ')}.`);
    }
  }
  return cfg as unknown as Config;
}

export const freezeConfig = (id: string, cfg: Config) => writeFile(join(runDir(id), 'config.json'), JSON.stringify(cfg, null, 2));
export const frozenConfig = async (id: string) => (await readJson(join(runDir(id), 'config.json'))) as unknown as Config;
