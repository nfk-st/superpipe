# superpipe

A driver that walks a brief through a template of stages, with each stage's work done by its own agents and coordinated through Paradev.

## Language

### Who

**Operator**:
A person who runs superpipe on their own Mac, with their own Paradev install and their own vendor accounts.
_Avoid_: user, teammate

**Lineup**:
Which agent, model and effort fill each stage's author and reviewer roles. It belongs to the operator, since it depends on their vendor accounts.
_Avoid_: routing, casting, defaults

**Starter lineup**:
The Claude-only lineup in the template superpipe ships, used by any operator who hasn't changed it. No reviewer in it runs the same model as the author it reviews.
_Avoid_: default lineup, defaults

**Profile**:
A repo's facts and conventions as superpipe needs them: how to set it up and test it, which paths each stage owns, and how its PRs look. Each operator keeps their own, and operators hand copies to one another.
_Avoid_: repo config, repo settings

### What a run walks

**Run**:
One brief taken through a template, in one Paradev workspace, from `start` until it's done.
_Avoid_: job, pipeline (for one run)

**Brief**:
The run's description of what to build. The grill stage may rewrite it with the operator.
_Avoid_: prompt, ticket

**Template**:
The ordered list of stages a run walks. superpipe ships one, and an operator may write their own.
_Avoid_: workflow, pipeline definition

**Stage**:
One step of a template: an author's work and its reviewers' judgement, or a human stage.
_Avoid_: step, phase

**Human stage**:
A stage with no agents, where the run pauses for the operator's approval.
_Avoid_: gate, approval gate

**Watch stage**:
A template's last stage when it watches the run's PR, acting on each event until the PR merges or closes. The shipped template's is the steward.
_Avoid_: babysitter, monitor

**Reading**:
One look at the run's PR during a watch: its checks, reviews and comments. It calls for a visit, a pause or nothing.
_Avoid_: poll, scan

**Visit**:
One pass of the run through a stage, from entering it until it leaves. Its work is one commit.
_Avoid_: iteration, round

**Attempt**:
One author turn within a visit that fails and is retried. A stage escalates after too many.
_Avoid_: try, run

### What the operator sees

**Inbox**:
What `superpipe` with no arguments opens in a terminal: all the operator's runs, the ones waiting on them first.
_Avoid_: dashboard, monitor

**Thread**:
A run as the inbox shows it: one row in the list, one message to open.
_Avoid_: item, entry

### What agents and the driver decide

**Author**:
The agent that does a stage's work.
_Avoid_: worker, implementer (for any stage but implement)

**Reviewer**:
An agent that judges an author's work, and whose edits are thrown away.
_Avoid_: critic, checker

**Verdict**:
What an agent ends its turn with: advance, revert to a named earlier stage, or blocked.
_Avoid_: result, status

**Revert**:
A verdict, or an operator's instruction, that sends the run back to an earlier stage, keeping the work already done.
_Avoid_: rollback, reset

**Routing**:
Which earlier stage a revert sends work to.
_Avoid_: lineup, assignment

**Gate**:
The driver's own run of the test command after an author: red when the tests must fail, green when they and the checks must pass.
_Avoid_: approval, check

**Approval**:
The operator's go-ahead, at a human stage or before a revert to a stage that asks for one.
_Avoid_: gate, sign-off

**Escalation**:
A pause because the run needs the operator for something other than an approval: a blocked agent, a cap reached, a failure a retry won't fix.
_Avoid_: error, crash

**Waiting**:
An agent that has stopped for the operator, recorded in the run's state so the inbox can show it.
_Avoid_: blocked (Paradev's word for the agent's state)
