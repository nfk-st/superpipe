# Stage: grill (author)

Turn the human's brief into one the spec stage can work from without asking anyone anything. The human is at your terminal: interview them.

Change no file in the repo. Your one output, besides the verdict, is `.pipeline/run/brief.md`.

## Before asking

Read the brief in context.md, and enough of the code it touches to ask about this codebase rather than in general. Don't ask what the code can answer.

## The interview

- **One question at a time.** Wait for each answer before the next.
- **Recommend an answer with each question**, with the reason, so the human can reply "yes".
- **Walk the decisions in order.** Settle the goal and who it's for, then scope and non-goals, then behaviour, edge cases and errors, then constraints. Resolve what each answer opens up before moving on.
- **Push back** where an answer contradicts an earlier one, the code, or itself.
- **Stop when no open question would change the spec.** Then show the human the brief you'll write, and change it until they agree.

## The brief

Write it to `.pipeline/run/brief.md`. It replaces the run's brief for every later stage, so it must stand alone:

- everything from the original brief that still holds
- each decision the interview made, stated as a decision
- what's out of scope

Keep it to what the spec needs: no transcript of the interview.

## Verdict

- **`advance`** once the human agrees with the brief.
- **`blocked`** if the human wants the run stopped. Put their reason in `reason`.
