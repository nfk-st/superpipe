/**
 * What one reading of the run's PR calls for: a visit by the watch stage, a pause, or nothing. Only the rules are here.
 * The driver does the reading, and remembers what each visit was given.
 */

/** One look at the run's PR, in gh's own JSON. */
export interface Reading {
  pr: { number: number; headRefOid: string; statusCheckRollup?: Record<string, string>[] };
  /** GitHub's REST lists: the reviews, the comments on lines of the diff, and those in the conversation. */
  reviews: any[];
  inline: any[];
  convo: any[];
  /** Who gh is logged in as. */
  viewer: string;
}

/** `held`: pending until a deployment protection rule lets it start, which mostly means until a person approves it. */
type Check = { name: string; link?: string; pending: boolean; held?: boolean; failed: boolean };

/**
 * gh's statusCheckRollup mixes check runs and commit statuses, each with its own words for the outcome. GitHub reports
 * an Actions job that ran over its `timeout-minutes` as cancelled, so that's a failure too.
 */
function checkOf(c: Record<string, string>): Check {
  if (c.__typename === 'StatusContext') return { name: c.context, link: c.targetUrl, pending: ['PENDING', 'EXPECTED'].includes(c.state), failed: ['FAILURE', 'ERROR'].includes(c.state) };
  return { name: c.workflowName ? `${c.workflowName} / ${c.name}` : c.name, link: c.detailsUrl, pending: c.status !== 'COMPLETED', held: c.status === 'WAITING', failed: ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'STARTUP_FAILURE'].includes(c.conclusion) };
}

/**
 * The newest run of each check. GitHub also lists the runs it replaced, as when editing a PR's title starts a workflow
 * again, and an old failure there is over. A run still going is the newest, and one skipped judged nothing. One cancelled
 * for a newer run of its workflow is over too, though that one may have skipped the job or named it differently.
 * shortcut: two triggers of one workflow share a name, so one's pass can hide the other's failure. gh's JSON doesn't name the trigger; ask GraphQL for it if that bites.
 */
function newestChecks(rollup: Record<string, string>[]): Check[] {
  const runId = (c: Record<string, string>) => Number(c.detailsUrl?.match(/\/runs\/(\d+)/)?.[1] ?? 0);
  const began = (id: number) => Math.min(...rollup.filter((c) => runId(c) === id).map((c) => Date.parse(c.startedAt)).filter((t) => t > 0));
  // A job that timed out shows as cancelled too, but a run beside it began long before it ended. The newer run of a
  // workflow that replaces its runs begins as the old one ends: from 9s before to 67s after, in 140 such jobs on GitHub.
  const replaced = (c: Record<string, string>) =>
    c.conclusion === 'CANCELLED' && c.workflowName && rollup.some((o) => o.workflowName === c.workflowName && runId(o) > runId(c) && began(runId(o)) > Date.parse(c.completedAt) - 60_000);
  const runs = rollup.filter((c) => c.conclusion !== 'SKIPPED' && !replaced(c)).map((c) => ({ check: checkOf(c), started: c.startedAt ?? '' }));
  runs.sort((a, b) => Number(a.check.pending) - Number(b.check.pending) || (a.started < b.started ? -1 : 1));
  return [...new Map(runs.map(({ check }) => [check.name, check] as const)).values()];
}

/**
 * Whether the repo gave a comment's author a say in it: a person with a role there, or a bot, which someone with one
 * installed. On a public repo anyone can comment, and the agent that reads it runs with permission prompts off.
 */
const hasRole = (c: any) => ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(c.author_association) || c.user?.type === 'Bot';

/**
 * What a reading calls for, or undefined for nothing yet. `before` is what earlier visits were given: comments and
 * reviews by node id, and the head whose failed CI the last such visit answered. `given` is what this visit adds to them.
 */
export function callsFor({ pr, reviews, inline, convo, viewer }: Reading, before: { seen?: string[]; visited?: string }, stage: string):
  { kind: 'pause'; message: string } | { kind: 'event'; ci?: string; feedback: string[]; given: string[] } | undefined {
  const head = pr.headRefOid;
  // The steward comments as whoever gh is logged in as, so comments from that account aren't events: the steward would
  // answer itself. The exception is one that starts with /superpipe, which is how the person asks the steward something.
  // The steward is told never to start a comment that way.
  // shortcut: an edit to a comment already given goes unseen. Compare `updated_at` too if reviewers come to rely on edits.
  const remarks = [
    ...reviews.filter((r) => r.body?.trim()).map((c) => ({ c, who: `Review by ${c.user?.login} (${c.state.toLowerCase().replace('_', ' ')})` })),
    // GitHub's docs want a reply addressed to its thread's first comment (though it re-roots a reply to a reply).
    ...inline.map((c) => ({ c, who: `${c.user?.login} on \`${c.path}:${c.line ?? c.original_line}\`, in thread ${c.in_reply_to_id ?? c.id}` })),
    ...convo.map((c) => ({ c, who: `${c.user?.login}` })),
  ].filter(({ c }) => (c.user?.login === viewer ? /^\s*\/superpipe\b/.test(c.body ?? '') : hasRole(c)) && !before.seen?.includes(c.node_id));

  const checks = newestChecks(pr.statusCheckRollup ?? []);
  const failed = checks.filter((c) => c.failed);
  // Only once every check has finished, so one visit answers every failure of this push. Comments don't wait for CI, and
  // CI doesn't wait for a held job, as few people approve one while the PR is red.
  // shortcut: a commit status that stays pending until a person acts, such as Prow's `tide`, still holds a failure back. Cap how long a failure waits if that bites.
  const ciFailed = failed.length > 0 && !checks.some((c) => c.pending && !c.held);
  const list = failed.map((c) => `- ${c.name}${c.link ? `: ${c.link}` : ''}`).join('\n');
  const ci = ciFailed && before.visited !== head ? head : undefined;
  if (!remarks.length) {
    if (!ciFailed) return;
    if (!ci) return { kind: 'pause', message: `CI still fails on ${head.slice(0, 8)}, which ${stage}'s last visit left unchanged:\n${list}\nFix it or re-run the checks, then resume. A resume gives ${stage} one more visit.` };
  }
  const said = remarks.map(({ c, who }) => `- ${who}: ${c.html_url}\n${(c.body ?? '').trim().replace(/^/gm, '  > ')}`).join('\n');
  return {
    kind: 'event',
    ci,
    feedback: [
      ...(ci ? [`CI failed on the PR's head, ${head.slice(0, 8)}. Fix what made these checks fail:\n${list}`] : []),
      ...(remarks.length
        ? [
            `New comments on PR #${pr.number}. Weigh each one: where it's right, fix the code. Where you don't act on it, reply on the PR to say why: in an inline comment's thread with \`gh api repos/{owner}/{repo}/pulls/${pr.number}/comments/<thread>/replies -f body='...'\`, and otherwise with \`gh pr comment ${pr.number} --body '...'\`. Replying is the one thing you may do on GitHub.\n${said}`,
          ]
        : []),
    ],
    given: remarks.map(({ c }) => c.node_id),
  };
}
