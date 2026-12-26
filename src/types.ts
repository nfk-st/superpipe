/** One agent launch: a Paradev preset id ("claude", "codex") or a host agent row UUID. */
export interface AgentSpec {
  agent: string;
  model?: string;
  effort?: string;
  /** Display name for logs and notifications. Defaults to agent[:model]. */
  label?: string;
}

/** One stage of a template, after the operator's, the preset's and the profile's `stages.<id>` are merged into it. */
export interface StageConfig {
  /** Unique within the template: lowercase letters, digits and dashes. Reverts and `--goto` name it. */
  id: string;
  /** A pause for your approval, which `resume --approve` gives. A human stage has no agents. */
  human?: boolean;
  /** The agent that produces the stage's work. Omit for review-only stages. */
  author?: AgentSpec;
  /** The author talks with you in its terminal: when it stops to wait, the driver waits for you instead of nudging it. */
  interactive?: boolean;
  /** Run in parallel after the author's work passes the gate. Any revert sends the work back. */
  reviewers?: AgentSpec[];
  /** Per-agent working time limit, excluding time spent waiting for a human. */
  timeoutSec?: number;
  /** Globs the author may write. `{paths.<name>}` stands for that profile path's globs, and `{slug}` for the run's slug. */
  writes?: string[];
  /** Carved out of `writes`. The pipeline's own files are always forbidden. */
  forbids?: string[];
  /**
   * red: the test command must fail once the author is done, until the branch has code no stage up to this one may write.
   * green: it and the profile's checks must pass.
   */
  gate?: 'red' | 'green';
  /** The conventional-commit type when the author's own subject is malformed. Default chore. */
  commitType?: string;
  /** Pause before a revert to this stage. */
  approveRevert?: boolean;
  /** Push the branch and open the PR once this stage advances. */
  pr?: boolean;
  /**
   * The last stage only. Watches the run's PR: each time CI fails on the head the run pushed, someone else with a role
   * on the repo comments or the human starts a comment with /superpipe, or a rebase onto the moved base conflicts or
   * fails the gate, is one visit, whose work the driver pushes. The run ends when the PR merges or closes.
   */
  watch?: 'pr';
  /** The four keys a profile may set: facts about the repo, not the operator's lineup or the template's shape. */
  extraWritable?: string[];
  extraForbidden?: string[];
  /** Carved out of this stage's forbidden globs. The pipeline's own files stay forbidden regardless. */
  forbiddenExcept?: string[];
  /** Author stages only. Run after the write-policy check, before the gate, with `{slug}` substituted. */
  checks?: string[];
}

export interface Config {
  /** The template's name: the operator's own in `<home>/templates`, else one shipped in `templates/`. */
  template: string;
  /** The spec format. A profile's preset is merged between the operator's config and the profile. Default markdown. */
  preset?: 'markdown' | 'openspec';
  /** The profile file this config was resolved from. */
  profile?: string;
  /** The CLI that `profile` starts to write a profile, with the prompt as its one argument. Read from the operator's config only. Default claude. */
  profileAgent?: string;
  /** Each: `{base}` stands for the commit the run forked from. */
  commands: {
    /** Exit 0 = pass. Run by the driver, never trusted from an agent's claim. */
    test: string;
    /** Typecheck, lint, build: run with the test command at every green gate. */
    checks?: string[];
  };
  /** Phrases, beyond the built-in ones, that mark an agent's failure as a quota or login problem, so the run pauses instead of retrying. Matched in the screen's last 20 lines, ignoring case. */
  fatalPhrases?: string[];
  paths: {
    /** Globs the spec stage owns. `{slug}` is substituted. */
    spec: string[];
    /** The single file agents are told to write/read as the spec. */
    specDoc: string;
    /** Globs the tests stage owns. Implement can never touch these. */
    tests: string[];
    /** Globs the ship stage may touch. */
    changelog?: string[];
  };
  stages: StageConfig[];
  /** `defaults.json` sets all but `maxReviewRounds`. */
  limits: {
    /** Failed attempts at one stage before escalating. */
    maxAttemptsPerStage: number;
    /** Reviewer-requested revision rounds at one stage before escalating. Default 4. */
    maxReviewRounds?: number;
    /** Stage runs (advances + retries + reverts) since the run started or was last resumed, before escalating. */
    maxTransitions: number;
    /** How long an agent may sit waiting for your input. */
    humanWaitSec: number;
    defaultTimeoutSec: number;
    /** Polling (a CLI without `agents wait`, or an agent that reports no state): a screen unchanged this long counts as idle. */
    stallSec: number;
    /** How often a watch stage reads its PR. */
    watchSec: number;
    /** How long a watch stage waits for its PR to merge or close, since the watch began or the run was last resumed. */
    watchDays: number;
  };
  /** Setup scripts run in the background; the driver waits for this file (worktree-relative) before starting. */
  setupReadyFile?: string;
  /** Default 900. */
  setupTimeoutSec?: number;
  /** Run by the driver in a new worktree before the first stage. Anything it writes must be ignored, or no stage could pass its write policy. */
  setup?: string;
  /** The repo's own agent instructions, worktree-relative. Default: AGENTS.md, else CLAUDE.md. */
  instructions?: string;
  /** False turns every red gate off, for pure refactors. Default true. */
  testsMustFailBeforeImplement?: boolean;
  ship?: {
    /** Push and open a PR at the stage marked `pr`. Default true. False also drops the watch stage, which would have no PR. */
    push?: boolean;
    draftPr?: boolean;
    /** "none": PRs get a title only, for repos where a bot writes the summary. Default "pr.md". */
    prBody?: 'pr.md' | 'none';
    /** Default: origin's HEAD branch. */
    baseBranch?: string;
  };
}

export type Role = 'author' | 'reviewer';

export interface HistoryEntry {
  ts: string;
  stage: string;
  event: 'enter' | 'advance' | 'retry' | 'revise' | 'revert' | 'goto' | 'escalate' | 'pause' | 'approve' | 'resume';
  detail: string;
}

export interface Pause {
  kind: 'approval' | 'escalation';
  message: string;
  /** A revert to an `approveRevert` stage, waiting for the human: approving it makes the jump. */
  pendingRevert?: { target: string; reason: string };
  /** HEAD when the run paused, so a resume can tell what the human changed meanwhile. */
  head?: string;
}

export interface RunState {
  /** The shape of this file. A run saved in another shape is refused rather than misread. */
  version: 2;
  id: string;
  slug: string;
  repo: string;
  dir: string;
  workspaceId: string;
  branch: string;
  baseBranch: string;
  /** Commit the run forked from. `git diff baseSha` is the whole feature. */
  baseSha: string;
  brief: string;
  /** The driver code's commit when the run started. The prompts and config are frozen, but the driver isn't. */
  driverCommit?: string;
  setupDone: boolean;
  /** The stage id the run is at. */
  current: string;
  status: 'running' | 'paused' | 'done';
  pause?: Pause;
  /** Failed attempts at the current stage since it was entered. */
  attempts: number;
  /** Reviewer-requested revision rounds at the current stage. Counted separately from failures. */
  reviewRounds: number;
  /** Stage runs since the run started or was last resumed, against `limits.maxTransitions`. */
  transitions: number;
  /** The author's commit while its reviewers run: anything they change is reset to it. */
  authorCommit?: string;
  /** An author turn has started and its work isn't committed yet. A resume commits it first. */
  turnOpen?: boolean;
  /** This visit's author advanced, with its work at `commit`, so a resume that finds nothing new goes straight to the checks and reviewers. */
  authored?: { commit: string; summary: string };
  /** Why the run went back. Shown at every stage from `target` on, until `from` advances again. */
  revisit?: { target: string; from: string; reasons: string[] };
  /** HEAD when each stage was last entered. Each visit's work is squashed onto it. */
  stageStart: Record<string, string>;
  /** Delivered to the next agent launched for the current stage, then cleared on advance. */
  feedback: string[];
  /** Human notes from resume --note. Shown to every agent for the rest of the run. */
  notes: string[];
  history: HistoryEntry[];
  activeTerminals: string[];
  /**
   * The watch stage's watch.
   * - since: when it began, or the run was last resumed.
   * - visiting: the visit in progress, with the head whose failed CI it answers, if any.
   * - visited: the head whose CI the last such visit answered, so CI still failing there pauses instead of looping.
   * - seen: the comments and reviews (by node id) already given to a visit.
   * - scannedAt: when the comment lists were last read.
   * - rebasedFrom: the PR's head before a rebase onto the moved base, the one head the push that follows may replace.
   *   Cleared once GitHub shows that push.
   * - rebasing: while that rebase is stopped on conflicts, the tip it's onto, the base it's from, and the files the stop
   *   left conflicted.
   */
  watch?: { since: string; visiting?: { ci?: string }; visited?: string; seen?: string[]; scannedAt?: string; rebasedFrom?: string; rebasing?: { onto: string; from: string; files: string[] } };
  /** The deny rules the driver added to the worktree's Claude Code settings, and whether it created the file, so it takes back only its own. */
  claudeDeny?: { added: string[]; created: boolean };
}

export interface Verdict {
  stage: string;
  verdict: 'advance' | 'revert' | 'blocked';
  target?: string;
  summary: string;
  reason: string;
  /** The commit subject for an author's work. Untrusted: the driver checks its shape and falls back to the summary. */
  subject?: string;
}
