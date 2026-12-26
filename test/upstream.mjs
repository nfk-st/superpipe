#!/usr/bin/env node
// Checks that the newest releases of the tools superpipe drives still have what it relies on.
// .github/workflows/upstream.yml runs it daily. Locally, on the versions you have:
//   paradev schema > /tmp/schema.json
//   PARADEV_SCHEMA=/tmp/schema.json CLAUDE_BIN=~/.local/share/claude/versions/<version> node test/upstream.mjs
import { readFileSync, writeFileSync } from 'node:fs';

// Every paradev command src/paradev.ts runs, with the flags it passes. The check below keeps this in step with that file.
const USED = {
  'projects list': ['local'],
  'projects create': ['local', 'name', 'import'],
  'workspaces create': ['local', 'project', 'name', 'branch', 'base-branch', 'skip-branch-prefix'],
  'workspaces get': ['local'],
  'agents list': ['local'],
  'agents create': ['local', 'workspace', 'agent', 'prompt', 'model', 'effort'],
  'agents wait': ['local', 'workspace', 'terminal', 'until', 'timeout'],
  'agents explain': ['local', 'workspace', 'terminal'],
  'sessions close': ['local', 'workspace', 'session'],
  'terminals list': ['local', 'workspace'],
  'terminals read': ['local', 'workspace', 'terminal', 'max-lines'],
  'terminals send': ['local', 'workspace', 'terminal', 'text', 'wait', 'until', 'timeout'],
  'terminals close': ['local', 'workspace', 'terminal'],
  'notifications show': ['body', 'sound', 'workspace', 'terminal'],
};
// The trust keys `start` reads (cli.ts TRUST), in the files that own them. Paradev's seeder writes all three agents' keys.
const TRUST = {
  'https://raw.githubusercontent.com/ParadevAI/Paradev/main/packages/host-service/src/trpc/router/workspace-creation/shared/seed-agent-trust.ts':
    ['hasTrustDialogAccepted', 'trust_level = "trusted"', 'trustedWorkspaces', 'antigravity-cli'],
  'https://raw.githubusercontent.com/openai/codex/main/codex-rs/config/src/config_toml.rs': ['pub trust_level: Option<TrustLevel>'],
};

const problems = [];
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

const schema = JSON.parse(readFileSync(process.env.PARADEV_SCHEMA, 'utf8'));
const commands = new Map();
const walk = (cs) => cs.forEach((c) => { commands.set(c.path.join(' '), new Set(c.options.map((o) => o.name))); walk(c.commands ?? []); });
walk(schema.commands);
const global = new Set(schema.globalOptions.map((o) => o.name));
for (const [cmd, flags] of Object.entries(USED)) {
  const has = commands.get(cmd);
  if (!has) { problems.push(`Paradev CLI ${schema.version} has no \`${cmd}\` command.`); continue; }
  const gone = flags.filter((f) => !has.has(f) && !global.has(f));
  if (gone.length) problems.push(`Paradev CLI ${schema.version}'s \`${cmd}\` has no ${gone.map((f) => `--${f}`).join(', ')}.`);
}

const src = read('../src/paradev.ts');
const calls = [...src.matchAll(/\['([a-z]+)', '([a-z]+)'/g)].map((m) => `${m[1]} ${m[2]}`);
const flags = [...src.matchAll(/'--([a-z-]+)'/g)].map((m) => m[1]);
const unlisted = [...new Set([...calls.filter((c) => !(c in USED)), ...flags.filter((f) => !Object.values(USED).flat().includes(f) && !global.has(f) && f !== 'help').map((f) => `--${f}`)])];
if (unlisted.length) problems.push(`src/paradev.ts runs ${unlisted.join(', ')}, which USED in test/upstream.mjs doesn't list. Add it there.`);

const deny = [...read('../src/driver.ts').match(/CLAUDE_DENY = \[([^\]]+)\]/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1].replace(/^Bash\((\w+):.*$/, '$1'));
const claude = readFileSync(process.env.CLAUDE_BIN).toString('latin1');
// shortcut: a substring test, which a rename only fails once the old name is gone from Claude Code's own text too.
const missing = deny.filter((name) => !claude.includes(name));
if (missing.length) problems.push(`Claude Code ${process.env.CLAUDE_VERSION ?? '(local)'} no longer mentions ${missing.join(', ')}, which the driver's deny rules name (driver.ts CLAUDE_DENY). A renamed tool slips its deny rule.`);

// Without it, `start` would refuse everyone who uses Claude Code.
if (!claude.includes('skipDangerousModePermissionPrompt')) problems.push(`Claude Code ${process.env.CLAUDE_VERSION ?? '(local)'} no longer mentions skipDangerousModePermissionPrompt, the setting \`start\` reads (cli.ts checkBypassAccepted).`);

for (const [url, keys] of Object.entries(TRUST)) {
  const r = await fetch(url);
  if (!r.ok) { problems.push(`Couldn't read ${url} (${r.status}). If it moved, find the trust keys' new home.`); continue; }
  const text = await r.text();
  const gone = keys.filter((k) => !text.includes(k));
  if (gone.length) problems.push(`${url} no longer has ${gone.map((k) => `\`${k}\``).join(', ')}, a trust key \`start\` reads (cli.ts TRUST).`);
}

const versions = `Checked Paradev CLI ${schema.version} and Claude Code ${process.env.CLAUDE_VERSION ?? '(local)'}.`;
const report = problems.length ? `${problems.map((p) => `- ${p}`).join('\n')}\n\n${versions}\n` : `All checks passed. ${versions}\n`;
process.stdout.write(report);
if (process.env.UPSTREAM_REPORT) writeFileSync(process.env.UPSTREAM_REPORT, report);
process.exit(problems.length ? 1 : 0);
