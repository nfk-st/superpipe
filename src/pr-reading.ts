/**
 * What one reading of the run's PR calls for: a visit by the watch stage, a pause, or nothing. Only the rules are here.
 * The driver does the reading, and remembers what each visit was given.
 */

/** One look at the run's PR, in gh's own JSON. */
export interface Reading {
  /** `gh pr view`'s number, headRefOid and statusCheckRollup. */
  pr: { number: number; headRefOid: string; statusCheckRollup?: Record<string, string>[] };
  /** GitHub's REST lists: the reviews, the comments on lines of the diff, and those in the conversation. */
  reviews: any[];
  inline: any[];
  convo: any[];
  /** Who gh is logged in as. */
  viewer: string;
}

type Check = { name: string; link?: string; pending: boolean; failed: boolean };

/** gh's statusCheckRollup mixes check runs and commit statuses, each with its own words for the outcome. */
function checkOf(c: Record<string, string>): Check {
  if (c.__typename === 'StatusContext') return { name: c.context, link: c.targetUrl, pending: ['PENDING', 'EXPECTED'].includes(c.state), failed: ['FAILURE', 'ERROR'].includes(c.state) };
  return { name: c.workflowName ? `${c.workflowName} / ${c.name}` : c.name, link: c.detailsUrl, pending: c.status !== 'COMPLETED', failed: ['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE'].includes(c.conclusion) };
}

/**
 * The newest run of each check. GitHub also lists the runs it replaced, as when editing a PR's title starts a workflow
 * again, and an old failure there is over. A run still going is the newest, and one cancelled or skipped judged nothing.
 * shortcut: two triggers of one workflow share a name, so one's pass can hide the other's failure. gh's JSON doesn't name the trigger; ask GraphQL for it if that bites.
 */
function newestChecks(rollup: Record<string, string>[]): Check[] {
  const newest = new Map<string, Check>();
  const runs = rollup.filter((c) => !['CANCELLED', 'SKIPPED'].includes(c.conclusion)).map((c) => ({ check: checkOf(c), started: c.startedAt ?? '' }));
  runs.sort((a, b) => Number(a.check.pending) - Number(b.check.pending) || (a.started < b.started ? -1 : 1));
  for (const { check } of runs) newest.set(check.name, check);
  return [...newest.values()];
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
  // Only once every check has finished, so one visit answers every failure of this push. Comments don't wait for CI.
  const ciFailed = failed.length > 0 && !checks.some((c) => c.pending);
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
